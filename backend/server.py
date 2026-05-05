import ast
import asyncio
import json
import logging
import os
import re
from contextlib import asynccontextmanager
from typing import Any, List, Optional, Set, Tuple

import torch
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig

logger = logging.getLogger("codementor")

_MODEL_ID = os.environ.get("CODEMENTOR_MODEL_ID", "likithyadavv/codementor-7b")

_tokenizer: Optional[Any] = None
_model: Optional[Any] = None
_on_cuda: bool = False


def _read_positive_int(env_name: str, default: int) -> int:
    raw = os.environ.get(env_name, "").strip()
    if not raw:
        return default
    try:
        v = int(raw)
        return v if v > 0 else default
    except ValueError:
        return default


def _agent_max_new_tokens() -> int:
    """CPU Agent runs are huge; shorten unless overridden."""
    if os.environ.get("CODEMENTOR_AGENT_MAX_TOKENS"):
        return _read_positive_int("CODEMENTOR_AGENT_MAX_TOKENS", 1024)
    return 1536 if _on_cuda else 896


def _debug_max_new_tokens() -> int:
    if os.environ.get("CODEMENTOR_DEBUG_MAX_TOKENS"):
        return _read_positive_int("CODEMENTOR_DEBUG_MAX_TOKENS", 512)
    return 900 if _on_cuda else 512


def _chat_max_new_tokens() -> int:
    if os.environ.get("CODEMENTOR_CHAT_MAX_TOKENS"):
        return _read_positive_int("CODEMENTOR_CHAT_MAX_TOKENS", 400)
    return 400 if _on_cuda else 220


def _hf_token() -> Optional[str]:
    t = os.environ.get("HF_TOKEN")
    return t.strip() if t and str(t).strip() else None


def _load_weights() -> None:
    global _tokenizer, _model, _on_cuda
    token = _hf_token()
    logger.info("Loading tokenizer: %s", _MODEL_ID)
    _tokenizer = AutoTokenizer.from_pretrained(_MODEL_ID, token=token)
    if _tokenizer.pad_token is None:
        _tokenizer.pad_token = _tokenizer.eos_token

    if torch.cuda.is_available():
        _on_cuda = True
        logger.info("CUDA available — loading in 4-bit (BitsAndBytes).")
        bnb_config = BitsAndBytesConfig(
            load_in_4bit=True,
            bnb_4bit_quant_type="nf4",
            bnb_4bit_compute_dtype=torch.float16,
        )
        _model = AutoModelForCausalLM.from_pretrained(
            _MODEL_ID,
            quantization_config=bnb_config,
            device_map="auto",
            token=token,
        )
    else:
        _on_cuda = False
        logger.warning(
            "No CUDA — loading on CPU in float16. A 7B model needs substantial RAM (~14GB+ for fp16); "
            "use a GPU or expect slow inference / possible OOM."
        )
        _model = AutoModelForCausalLM.from_pretrained(
            _MODEL_ID,
            dtype=torch.float16,
            device_map="cpu",
            token=token,
            low_cpu_mem_usage=True,
        )

    _model.eval()
    logger.info("Model ready on device: %s", next(_model.parameters()).device)


@asynccontextmanager
async def lifespan(app: FastAPI):
    if _hf_token() is None:
        logger.warning(
            "HF_TOKEN is not set. Public models may still download; gated models will fail. "
            'PowerShell: $env:HF_TOKEN = "hf_..."'
        )
    try:
        await asyncio.to_thread(_load_weights)
    except Exception as e:
        logger.exception("Failed to load model")
        raise RuntimeError(
            "Could not load CodeMentor weights. Check HF_TOKEN, disk space, and CUDA/RAM. "
            f"Original error: {e}"
        ) from e
    yield


app = FastAPI(lifespan=lifespan)


@app.get("/health")
def health() -> dict:
    ok = bool(_tokenizer is not None and _model is not None)
    return {"ok": ok, "device": "cuda" if _on_cuda else "cpu"}


def _messages_to_hf_roles(messages: List[dict]) -> List[dict]:
    out: List[dict] = []
    for m in messages:
        role = m.get("role", "user")
        content = m.get("content", "")
        if role not in ("system", "user", "assistant"):
            role = "user"
        out.append({"role": role, "content": content})
    return out


def _generate(messages: List[dict], *, max_new_tokens: int, temperature: float) -> str:
    if _tokenizer is None or _model is None:
        raise HTTPException(status_code=503, detail="Model is not loaded yet.")

    msgs = _messages_to_hf_roles(messages)
    prompt = _tokenizer.apply_chat_template(
        msgs,
        tokenize=False,
        add_generation_prompt=True,
    )
    inputs = _tokenizer(prompt, return_tensors="pt")
    device = next(_model.parameters()).device
    inputs = {k: v.to(device) for k, v in inputs.items()}

    with torch.inference_mode():
        outputs = _model.generate(
            **inputs,
            max_new_tokens=max_new_tokens,
            do_sample=True,
            temperature=temperature,
            top_p=0.9,
            repetition_penalty=1.2,
            pad_token_id=_tokenizer.pad_token_id,
        )

    in_len = inputs["input_ids"].shape[1]
    new_tokens = outputs[0, in_len:]
    text = _tokenizer.decode(new_tokens, skip_special_tokens=True).strip()
    return text


class MentionedFile(BaseModel):
    path: str
    content: str


class AgentRequest(BaseModel):
    description: str
    language: str
    mentioned_files: List[MentionedFile] = []


class DiagnosticItem(BaseModel):
    path: str
    line: Optional[int] = None
    message: str
    severity: Optional[str] = None


class CodeSnippet(BaseModel):
    path: str
    content: str


class DebugRequest(BaseModel):
    message: str
    language: str
    history: list = []
    diagnostics: List[DiagnosticItem] = []
    code_snippets: List[CodeSnippet] = []
    mentioned_files: List[MentionedFile] = []


class ErrorRequest(BaseModel):
    code: str
    error: str
    language: str
    error_line: int


class ChatRequest(BaseModel):
    message: str
    history: list
    language: str
    mentioned_files: List[MentionedFile] = []


def _format_mentioned_files(files: List[MentionedFile]) -> str:
    if not files:
        return ""
    parts: List[str] = []
    for f in files[:25]:
        c = f.content if len(f.content) <= 80000 else f.content[:80000] + "\n/* truncated */"
        parts.append(f"### @{f.path}\n```\n{c}\n```")
    return "## Files the student referenced with @ (full contents; use as primary context)\n" + "\n\n".join(parts)


def _user_agent_blob(description: str, language: str, files: List[MentionedFile]) -> str:
    base = (
        f"I want to build: {description}\nPreferred language: {language}\n"
        "Agent output must be stubs/snippets + TODOs only (no full runnable implementation)."
    )
    extra = _format_mentioned_files(files)
    return f"{base}\n\n{extra}" if extra else base


def _language_context_instruction(language: str) -> str:
    """Bias the model toward multilinguality; avoid assuming Python when unspecified."""
    raw = (language or "general").strip().lower()
    if raw in ("general", "plaintext"):
        return (
            "Language context: unspecified — mentor across mainstream programming languages "
            "(e.g. Python, JavaScript, TypeScript, Java, C#, C/C++, Go, Rust, Kotlin, Swift, Ruby, PHP, SQL, shell). "
            "Do not assume Python in greetings or generic questions; tie answers to whatever language "
            "or stack the student names, attaches with @-files, or pastes."
        )
    return (
        f"Language hint from the student's editor/workspace: **{language}**. "
        "Prioritize this stack when giving examples; stay flexible if they switch languages."
    )


def _strip_agent_json_decorators(text: str) -> str:
    """Remove ``` fences and a leading label like `json` before `{` that models emit."""
    t = text.replace("```json", "").replace("```JSON", "").replace("```", "").strip()
    tl = t.lstrip()
    if tl.lower().startswith("json"):
        rest = tl[4:].lstrip()
        if rest.startswith("{"):
            return rest
    return t


def _trailing_parts_backslashes(parts: List[str]) -> int:
    b = 0
    ix = len(parts) - 1
    while ix >= 0 and parts[ix] == "\\":
        b += 1
        ix -= 1
    return b


def _repair_invalid_escapes_inside_json_strings(blob: str) -> str:
    """
    LLM outputs often violate JSON escapes (e.g. \\ before @).

    Tracks double-quoted spans; inside them, collapses stray backslashes so json.loads succeeds.
    """
    parts: List[str] = []
    i = 0
    instr = False

    def read_unicode_escape(start_idx: int) -> Tuple[bool, List[str], int]:
        """\\uXXXX only; incomplete \\u yields (False,[],start_idx)."""
        if start_idx >= len(blob) or blob[start_idx] != "u":
            return False, [], start_idx
        seq: List[str] = ["u"]
        j = start_idx + 1
        for _ in range(4):
            if j >= len(blob) or blob[j] not in "0123456789abcdefABCDEF":
                return False, [], start_idx
            seq.append(blob[j])
            j += 1
        return True, seq, j

    while i < len(blob):
        ch = blob[i]
        if ch == '"' and _trailing_parts_backslashes(parts) % 2 == 0:
            instr = not instr
            parts.append(ch)
            i += 1
            continue
        if instr and ch == "\\" and i + 1 < len(blob):
            nxt = blob[i + 1]
            if nxt == "u":
                ok_u, uch, ji = read_unicode_escape(i + 1)
                if ok_u:
                    parts.append("\\")
                    parts.extend(uch)
                    i = ji
                    continue
                parts.append(nxt)
                i += 2
                continue
            if nxt in '"\\/bfnrt':
                parts.append("\\")
                parts.append(nxt)
                i += 2
                continue
            parts.append(nxt)
            i += 2
            continue

        parts.append(ch)
        i += 1

    return "".join(parts)


def _extract_outer_json_braces(text: str) -> str:
    i = text.find("{")
    j = text.rfind("}")
    if i >= 0 and j > i:
        return text[i : j + 1].strip()
    return text.strip()


def _repair_triple_quoted_file_contents(text: str) -> str:
    """LLMs sometimes emit Python-style \"\"\" for file bodies inside pseudo-JSON."""

    def repl(m: re.Match[str]) -> str:
        inner = m.group(1)
        return '"content": ' + json.dumps(inner)

    return re.sub(r'"content"\s*:\s*"""([\s\S]*?)"""', repl, text, flags=re.IGNORECASE)


def _repair_unquoted_folder_structure(text: str) -> str:
    r"""Turn \"folder_structure\": junk , \"files\" into a quoted JSON string for junk."""
    m = re.search(r'"folder_structure"\s*:\s*', text)
    if not m:
        return text
    start = m.end()
    mf = re.search(r',\s*"files"', text[start:])
    if not mf:
        return text
    end = start + mf.start()
    raw_val = text[start:end].strip()
    if raw_val.startswith('"'):
        return text
    val = raw_val.strip().rstrip(",").strip()
    return text[:start] + json.dumps(val) + text[end:]


def _read_loose_json_string(s: str, idx: int) -> Tuple[str, int]:
    """
    Read a JSON-ish double-quoted value starting immediately after opening quote.

    Lets models emit invalid escapes (\\\" is fine; stray \\ drops the backslash visually here).

    If there is no closing quote (truncated completion), consumes to end of buffer.
    """
    out: List[str] = []
    j = idx
    while j < len(s):
        ch = s[j]
        if ch == '"' and _trailing_parts_backslashes(out) % 2 == 0:
            return "".join(out), j + 1
        if ch == "\\" and j + 1 < len(s):
            nxt = s[j + 1]
            if nxt == "u":
                hexdigits: List[str] = []
                k = j + 2
                for _ in range(4):
                    if k >= len(s) or s[k] not in "0123456789abcdefABCDEF":
                        break
                    hexdigits.append(s[k])
                    k += 1
                if len(hexdigits) == 4:
                    out.append(chr(int("".join(hexdigits), 16)))
                    j = k
                    continue
                out.append(nxt)
                j += 2
                continue
            if nxt == '"':
                out.append('"')
                j += 2
                continue
            if nxt == "\\":
                out.append("\\")
                j += 2
                continue
            if nxt == "/":
                out.append("/")
                j += 2
                continue
            if nxt == "b":
                out.append("\b")
                j += 2
                continue
            if nxt == "f":
                out.append("\f")
                j += 2
                continue
            if nxt == "n":
                out.append("\n")
                j += 2
                continue
            if nxt == "r":
                out.append("\r")
                j += 2
                continue
            if nxt == "t":
                out.append("\t")
                j += 2
                continue
            out.append(nxt)
            j += 2
            continue
        out.append(ch)
        j += 1
    return "".join(out), len(s)


def _salvage_loose_quoted_scalar(c: str, key: str) -> Optional[str]:
    m = re.search(r'"' + re.escape(key) + r'"\s*:\s*"', c)
    if not m:
        return None
    val, _ = _read_loose_json_string(c, m.end())
    return val


def _salvage_files_loose_quoted(c: str) -> List[dict]:
    pairs: List[dict] = []
    offset = 0
    for _ in range(500):
        m = re.search(r'"filename"\s*:\s*"', c[offset:])
        if not m:
            break
        q = offset + m.end()
        fn, j = _read_loose_json_string(c, q)
        m2 = re.search(r'"content"\s*:\s*"', c[j:])
        if not m2:
            break
        q2 = j + m2.end()
        body, j2 = _read_loose_json_string(c, q2)
        pairs.append({"filename": fn, "content": body})
        if j2 <= offset:
            break
        offset = j2
    return pairs


def _salvage_files_triple_quote(raw: str) -> List[dict]:
    pairs: List[dict] = []
    for fm in re.finditer(
        r'"filename"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"content"\s*:\s*"""([\s\S]*?)"""',
        raw,
        re.IGNORECASE,
    ):
        fn = fm.group(1).replace("\\\"", '"').replace("\\\\", "\\")
        pairs.append({"filename": fn, "content": fm.group(2)})
    return pairs


def _salvage_agent_bundle(raw: str) -> Optional[dict]:
    """If JSON stays invalid after repairs, scrape enough fields for a usable scaffold."""
    c = _strip_agent_json_decorators(raw)
    files = _salvage_files_triple_quote(c)
    if not files:
        files = _salvage_files_loose_quoted(c)
    if not files:
        return None

    project_name = _salvage_loose_quoted_scalar(c, "project_name")
    if project_name is None:
        p2 = re.search(r'"project_name"\s*:\s*([\w-]+)', c)
        project_name = (p2.group(1).strip('"') if p2 else "ScaffoldProject")

    brief = "Starter scaffold (recovered after invalid mentor JSON)."
    br = _salvage_loose_quoted_scalar(c, "brief")
    if br is not None:
        brief = br

    fst_lines = ["(recovered layout — model emitted invalid folder_structure)"]
    fs_loose = _salvage_loose_quoted_scalar(c, "folder_structure")
    if fs_loose is not None:
        fst_lines = [fs_loose]
    fst_lines.extend(f"- {entry['filename']}" for entry in files)

    return {
        "project_name": project_name,
        "brief": brief,
        "folder_structure": "\n".join(fst_lines),
        "files": files,
    }


def _parse_agent_json(raw: str) -> dict:
    if not isinstance(raw, str) or not raw.strip():
        return {"error": "Empty agent response", "raw": raw}

    normalized = _strip_agent_json_decorators(raw)
    cleaned = _extract_outer_json_braces(normalized)
    escaped = _repair_invalid_escapes_inside_json_strings(cleaned)

    attempts: Tuple[str, ...] = (
        cleaned,
        escaped,
        _repair_unquoted_folder_structure(cleaned),
        _repair_unquoted_folder_structure(escaped),
        _repair_triple_quoted_file_contents(cleaned),
        _repair_triple_quoted_file_contents(escaped),
        _repair_triple_quoted_file_contents(_repair_unquoted_folder_structure(cleaned)),
        _repair_triple_quoted_file_contents(_repair_unquoted_folder_structure(escaped)),
        _repair_unquoted_folder_structure(_repair_triple_quoted_file_contents(cleaned)),
        _repair_unquoted_folder_structure(_repair_triple_quoted_file_contents(escaped)),
    )

    seen: Set[str] = set()
    for blob in attempts:
        if blob in seen:
            continue
        seen.add(blob)
        try:
            return json.loads(blob)
        except (json.JSONDecodeError, TypeError, ValueError):
            continue

    salvaged = _salvage_agent_bundle(raw)
    if salvaged:
        logger.warning("Agent JSON malformed; salvaged scaffold from fragments.")
        return salvaged

    return {"error": "Could not parse agent JSON", "raw": raw}


def _is_name_main_compare(node: ast.expr) -> bool:
    """Match `if __name__ == "__main__"` (and common variants)."""
    if isinstance(node, ast.Compare) and len(node.ops) == 1 and isinstance(node.ops[0], ast.Eq):
        lhs, rhs = node.left, node.comparators[0]
        if isinstance(lhs, ast.Name) and lhs.id == "__name__":
            if isinstance(rhs, ast.Constant) and rhs.value == "__main__":
                return True
        if isinstance(rhs, ast.Name) and rhs.id == "__name__":
            if isinstance(lhs, ast.Constant) and lhs.value == "__main__":
                return True
    return False


def _is_dunder_main_if(node: ast.If) -> bool:
    return _is_name_main_compare(node.test)


def _stub_function_body(defn: ast.AsyncFunctionDef | ast.FunctionDef) -> None:
    defn.body = [ast.Pass()]


def _stub_class_body(cls: ast.ClassDef) -> None:
    nb: List[ast.stmt] = []
    for item in cls.body:
        if isinstance(item, ast.FunctionDef):
            _stub_function_body(item)
            nb.append(item)
        elif isinstance(item, ast.AsyncFunctionDef):
            _stub_function_body(item)
            nb.append(item)
        elif isinstance(item, ast.Pass):
            nb.append(item)
    cls.body = nb if nb else [ast.Pass()]


def _enforce_python_skeleton(source: str) -> str:
    """Hard policy: strip Python agent output to imports + stubs (model often ignores prompts)."""
    if os.environ.get("CODEMENTOR_NO_PYTHON_STUB", "").strip():
        return source
    try:
        tree = ast.parse(source)
    except SyntaxError:
        logger.warning("Agent Python could not be parsed; leaving content unchanged.")
        return source

    fut: List[ast.stmt] = []
    imps: List[ast.stmt] = []
    misc: List[ast.stmt] = []

    for node in tree.body:
        if isinstance(node, ast.ImportFrom) and node.module == "__future__":
            fut.append(node)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            imps.append(node)
        elif isinstance(node, ast.FunctionDef):
            _stub_function_body(node)
            misc.append(node)
        elif isinstance(node, ast.AsyncFunctionDef):
            _stub_function_body(node)
            misc.append(node)
        elif isinstance(node, ast.ClassDef):
            _stub_class_body(node)
            misc.append(node)
        elif isinstance(node, ast.If) and _is_dunder_main_if(node):
            node.body = [
                ast.Expr(
                    ast.Constant(
                        "TODO student: CLI / main flow (implement menu, argparse, etc.)"
                    )
                )
            ]
            node.orelse = []
            misc.append(node)
        else:
            # Drop module-level assignments, bare asserts, stray code fragments.
            continue

    tree.body = fut + imps + misc
    ast.fix_missing_locations(tree)
    header = "# CodeMentor scaffold (server stripped full implementations).\n# Replace pass / TODO markers with real logic.\n\n"
    try:
        return header + ast.unparse(tree).rstrip() + "\n"
    except Exception:
        logger.exception("Failed to unparse skeletonized AST.")
        return source


def _enforce_scaffold_policy_on_agent(payload: dict) -> dict:
    """Post-process `/agent` JSON so Python outputs cannot ship full runnable apps."""
    if not isinstance(payload, dict) or isinstance(payload.get("error"), str):
        return payload
    files = payload.get("files")
    if not isinstance(files, list):
        return payload

    patched: List[Any] = []
    stripped_py = False
    for entry in files:
        if not isinstance(entry, dict):
            patched.append(entry)
            continue
        fn = entry.get("filename")
        content = entry.get("content")
        if isinstance(fn, str) and isinstance(content, str) and fn.lower().endswith(".py"):
            new_body = _enforce_python_skeleton(content)
            if new_body.strip() != content.strip():
                stripped_py = True
            patched.append({**entry, "content": new_body})
        else:
            patched.append(entry)

    out: dict = {**payload, "files": patched}
    if stripped_py:
        tag = "(Python files were skeletonized server-side — only stubs were kept.)"
        brief = out.get("brief")
        if isinstance(brief, str) and tag not in brief:
            out["brief"] = f"{brief.rstrip()}\n\n{tag}"
    return out


@app.post("/agent")
def agent_build(req: AgentRequest):
    """Scaffold a project with hints/snippets, folder explanation, and brief."""
    ntok = _agent_max_new_tokens()
    logger.info("POST /agent — generating scaffolding (max_new_tokens=%s, device=%s)", ntok, "cuda" if _on_cuda else "cpu")
    messages = [
        {
            "role": "system",
            "content": """You are a programming mentor who creates FOLDER LAYOUT + SNIPPET SCAFFOLDS only.
The student must write the real logic. You are NOT allowed to hand them a finished, runnable app.

Respond ONLY with a single JSON object (no markdown outside JSON) with this exact shape:
{
  "project_name": "PascalCaseFolderName",
  "brief": "2-4 sentences: what the app does and learning goals",
  "folder_structure": "A short markdown or ASCII tree explaining folders/files and how they connect",
  "files": [
    {
      "filename": "src/main.py",
      "content": "Snippets + stubs only: imports, function signatures with pass or NotImplementedError, # TODO lines, one tiny example if needed. NOT a complete program."
    }
  ]
}
SCAFFOLD RULES (strict):
- Output is a learning skeleton: directory names + a few files with signatures, comments, and at most tiny illustrative fragments (a few lines each).
- FORBIDDEN: complete calculators, full CLI menus, full if/elif trees that wire every feature, copy-paste production code, or anything the student can run end-to-end without writing missing pieces.
- REQUIRED: leave core behavior unimplemented — use pass, raise NotImplementedError(\"TODO: student implements\"), or empty bodies with # TODO explaining what to add.
- Prefer 2-5 small files (e.g. main stub + optional module with empty operations). Do not bloat; one main file is OK if it stays a stub.
- Per file: keep student-facing code short (aim under ~35 lines of non-comment logic); long files are wrong for this task.
- brief and folder_structure explain what the student will build and where each stub lives; do not put the full algorithm there either.
- The student may attach workspace files with @path; honor that when naming layout or stubs.
- Honor **Preferred language** for extensions and idioms; if Preferred language is the word general, infer from what they wrote — avoid assuming Python silently if they named another stack.
JSON HARD RULES:
- Valid JSON only, one object; no trailing commas. Every string uses double quotes; escape internal quotes; use \\n for newlines in strings — NEVER \"\"\" triple quotes inside JSON.
- folder_structure MUST be one JSON string value (escaped tree/markdown inside quotes). NEVER raw pipe-lines like |- outside quotes.
Respond with ONLY valid JSON parsable by json.loads.""",
        },
        {
            "role": "user",
            "content": _user_agent_blob(req.description, req.language, req.mentioned_files),
        },
    ]
    raw = _generate(messages, max_new_tokens=ntok, temperature=0.28)
    return _enforce_scaffold_policy_on_agent(_parse_agent_json(raw))


@app.post("/generate_project")
def generate_project_legacy(req: AgentRequest):
    """Alias for older clients."""
    return agent_build(req)


@app.post("/debug")
def debug_project(req: DebugRequest):
    """Project-wide debug guidance from diagnostics + snippets (Socratic)."""
    diag_lines = []
    for d in req.diagnostics[:200]:
        loc = f"{d.path}:{d.line}" if d.line else d.path
        sev = d.severity or "?"
        diag_lines.append(f"- [{sev}] {loc} — {d.message[:400]}")
    diag_blob = "\n".join(diag_lines) if diag_lines else "(no compiler/linter diagnostics collected)"

    snippet_parts = []
    for s in req.code_snippets[:60]:
        c = s.content if len(s.content) <= 8000 else s.content[:8000] + "\n/* truncated */"
        snippet_parts.append(f"### {s.path}\n```\n{c}\n```")
    snip_blob = "\n\n".join(snippet_parts) if snippet_parts else "(no file contents supplied)"

    sys_msg = f"""You are a debugging mentor for a whole codebase.
{_language_context_instruction(req.language)}

RULES:
- Use the diagnostics list and code samples to summarize what is going wrong across the project.
- Do NOT dump full fixed source files. Point to files/lines and explain patterns.
- Be Socratic: ask guiding questions so the student fixes issues themselves.
- If data is incomplete, say what is missing and what they should check next.
- Use clear sections (e.g. Summary, Likely causes, What to check next)."""

    mention_extra = ""
    if req.mentioned_files:
        mention_extra = "\n\n" + _format_mentioned_files(req.mentioned_files)

    user_blob = f"""Student request:
{req.message}
{mention_extra}

## Collected diagnostics
{diag_blob}

## Code samples (may be truncated)
{snip_blob}"""

    dtok = _debug_max_new_tokens()
    logger.info("POST /debug (max_new_tokens=%s)", dtok)
    messages: List[dict] = [{"role": "system", "content": sys_msg}]
    for h in req.history:
        if isinstance(h, dict) and "role" in h and "content" in h:
            messages.append({"role": h["role"], "content": str(h["content"])})
    messages.append({"role": "user", "content": user_blob})

    response_text = _generate(messages, max_new_tokens=dtok, temperature=0.55)
    return {"response": response_text}


@app.post("/error")
def guide_error(req: ErrorRequest):
    is_big = len(req.error) > 100 or "Exception" in req.error or "Error" in req.error

    messages = [
        {
            "role": "system",
            "content": f"""You are a Socratic programming tutor.
Student has an error on line {req.error_line}.
Error: {req.error}
{_language_context_instruction(req.language)}
RULES:
- NEVER give the fix directly
- Ask 1 guiding question pointing to the issue
- Be brief — max 2 sentences""",
        },
        {
            "role": "user",
            "content": f"I have this error:\n{req.error}\n\nMy code:\n{req.code}",
        },
    ]
    hint = _generate(messages, max_new_tokens=100, temperature=0.7)
    return {
        "hint": hint,
        "is_big": is_big,
    }


@app.post("/chat")
def chat(req: ChatRequest):
    messages = [
        {
            "role": "system",
            "content": f"""You are a Socratic programming mentor for ideas, design, and learning — any language or stack.

{_language_context_instruction(req.language)}
STRICT RULES:
- NEVER give the full answer or complete production-ready code for assignments
- Prefer questions, small nudges, and step-by-step thinking
- At most 1-2 short questions or hints per reply unless the student asks for structure""",
        }
    ]
    for h in req.history:
        if isinstance(h, dict) and "role" in h and "content" in h:
            messages.append({"role": h["role"], "content": h["content"]})
    user_msg = req.message
    mf = _format_mentioned_files(req.mentioned_files)
    if mf:
        user_msg = f"{user_msg}\n\n{mf}"
    messages.append({"role": "user", "content": user_msg})

    ctok = _chat_max_new_tokens()
    logger.info("POST /chat (max_new_tokens=%s, device=%s)", ctok, "cuda" if _on_cuda else "cpu")
    response_text = _generate(messages, max_new_tokens=ctok, temperature=0.7)
    return {"response": response_text}
