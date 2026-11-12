"""웸반야마 지급검수 — 발주서·입고 확인서·청구서 3-way 대조 서비스 (Vercel + Supabase)

- Vercel 서버리스 함수 하나(/api/*)가 모든 API를 처리합니다. 화면은 public/ 에서 바로 나갑니다.
- 건 정보는 Supabase Postgres 의 cases 테이블에, 올린 서류는 Supabase Storage 버킷에 저장합니다.
- 서류 파일은 브라우저가 Supabase Storage 로 바로 올립니다 (Vercel 요청 크기 4.5MB 제한을 피함).
- 서버리스는 응답 뒤에 코드가 멈추므로 백그라운드 작업자가 없습니다. 화면이 2초마다
  POST /api/advance 를 부르면, 그때 대기 건을 Upstage 로 보내고 실행 중인 건의 상태를 확인합니다.
  같은 건을 두 번 처리하지 않도록 상태 조건부 갱신(status=eq.…)으로 잠급니다.
- 키(UPSTAGE_API_KEY, SUPABASE_SERVICE_ROLE_KEY)는 서버 환경변수에만 두고 브라우저로 보내지 않습니다.
- 파이썬 기본 라이브러리만 씁니다.
"""
import csv
import io
import json
import mimetypes
import os
import re
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load_env(path: Path):
    """로컬 개발용(.env). Vercel 에서는 프로젝트 환경변수를 씁니다."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


load_env(ROOT / ".env")


def env(name, default=""):
    """Vercel 화면에 값을 붙여 넣을 때 따옴표·공백·줄바꿈이 같이 들어가는 경우가 있어 벗겨 낸다."""
    return (os.getenv(name) or default).strip().strip('"').strip("'").strip()


API_KEY = env("UPSTAGE_API_KEY")
PROJECT_ID = env("UPSTAGE_PROJECT_ID")
AGENT_ID = env("AGENT_ID", "agt_X3ifuj52zeb9rBJddXTxDC")
CONFIG_ID = env("CONFIG_ID", "1")
API_BASE = env("UPSTAGE_BASE_URL", "https://api.upstage.ai/v2").rstrip("/")
SUPABASE_URL = env("SUPABASE_URL").rstrip("/")
SUPABASE_KEY = env("SUPABASE_SERVICE_ROLE_KEY") or env("SUPABASE_SECRET_KEY")
BUCKET = env("SUPABASE_BUCKET", "wembanyama")
MAX_ACTIVE = int(os.getenv("WORKERS", "3"))          # 동시에 Upstage 에서 돌리는 건 수
POLL_SEC = float(os.getenv("POLL_SEC", "3"))
JOB_TIMEOUT_SEC = int(os.getenv("JOB_TIMEOUT_SEC", "900"))
STALE_UPLOAD_SEC = 150                               # 올리다 함수가 끊긴 건은 이 시간 뒤 다시 대기열로
MAX_FILE_MB = 30
ALLOWED_EXT = {".pdf", ".jpg", ".jpeg", ".png", ".tif", ".tiff", ".bmp", ".heic", ".docx", ".xlsx", ".pptx", ".hwp", ".hwpx"}
RUNNING = ("queued", "uploading", "running")
KST = timezone(timedelta(hours=9))


def now():
    """한국 시간 (Vercel 서버는 UTC)."""
    return datetime.now(KST).replace(tzinfo=None).isoformat(timespec="seconds")


def _ssl_context():
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


SSL_CTX = _ssl_context()


class ApiError(Exception):
    def __init__(self, status, message, detail=None):
        super().__init__(message)
        self.status, self.message, self.detail = status, message, detail


# ============================================================ Supabase ====
def sb_ready():
    return bool(SUPABASE_URL and SUPABASE_KEY)


def sb(method, path, body=None, headers=None, timeout=30, raw=False):
    if not sb_ready():
        raise ApiError(500, "Supabase 설정이 없습니다 (환경변수 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)")
    h = {"apikey": SUPABASE_KEY}
    if SUPABASE_KEY.startswith("eyJ"):  # 예전 service_role JWT. 새 sb_secret_ 키는 apikey 헤더만
        h["Authorization"] = f"Bearer {SUPABASE_KEY}"
    if isinstance(body, (dict, list)):
        body = json.dumps(body, ensure_ascii=False).encode()
        h["Content-Type"] = "application/json"
    h.update(headers or {})
    req = urllib.request.Request(SUPABASE_URL + path, data=body, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as r:
            data = r.read()
            if raw:
                return data
            return json.loads(data) if data and "json" in (r.headers.get("Content-Type") or "") else None
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        raise ApiError(502, f"Supabase 오류 {e.code}: {text[:200]}", {"code": e.code})
    except urllib.error.URLError as e:
        raise ApiError(502, f"Supabase 에 연결하지 못했습니다: {e.reason}")


def q(v):
    return urllib.parse.quote(str(v), safe="")


# ---------------------------------------------------------------- 건 저장소
COLS = "select=id,status,data"


def row_to_case(row):
    c = dict(row.get("data") or {})
    c["id"], c["status"] = row["id"], row["status"]
    return c


class Store:
    """cases 테이블: id · status(잠금용으로 따로 둠) · data(jsonb, 나머지 전부) · raw(처리 로그)."""

    def query(self, filters, order="created_at.desc,id.desc"):
        rows = sb("GET", f"/rest/v1/cases?{COLS}&{filters}&order={order}") or []
        return [row_to_case(r) for r in rows]

    def find(self, cid):
        rows = sb("GET", f"/rest/v1/cases?{COLS}&id=eq.{q(cid)}") or []
        return row_to_case(rows[0]) if rows else None

    def get(self, cid):
        c = self.find(cid)
        if not c:
            raise ApiError(404, "없는 건입니다")
        return c

    def save(self, c, expect=None):
        """expect 를 주면 DB의 status 가 그 값일 때만 저장한다 (다른 요청이 먼저 바꿨으면 False)."""
        data = {k: v for k, v in c.items() if k not in ("id", "status")}
        f = f"id=eq.{q(c['id'])}" + (f"&status=eq.{q(expect)}" if expect else "")
        rows = sb("PATCH", f"/rest/v1/cases?{f}",
                  {"status": c["status"], "data": data, "updated_at": datetime.now(timezone.utc).isoformat()},
                  {"Prefer": "return=representation"})
        return bool(rows)

    def mutate(self, cid, fn):
        """읽고 → fn(c) 로 고치고 → 그 사이 상태가 안 바뀌었을 때만 저장 (바뀌었으면 다시 읽어 재시도)."""
        for _ in range(3):
            c = self.get(cid)
            before = c["status"]
            out = fn(c)
            if self.save(c, expect=before):
                return c if out is None else out
        raise ApiError(409, "다른 곳에서 동시에 바뀌었습니다. 다시 시도해 주세요")

    def save_raw(self, cid, job):
        sb("PATCH", f"/rest/v1/cases?id=eq.{q(cid)}", {"raw": job}, {"Prefer": "return=minimal"})

    def get_raw(self, cid):
        rows = sb("GET", f"/rest/v1/cases?select=raw&id=eq.{q(cid)}") or []
        if not rows:
            raise ApiError(404, "없는 건입니다")
        return rows[0].get("raw")

    def create(self, c):
        day = datetime.now(KST).strftime("%y%m%d")
        for _ in range(5):
            ids = {r["id"] for r in (sb("GET", f"/rest/v1/cases?select=id&id=like.{q(day + '-*')}") or [])}
            n = len(ids) + 1
            while f"{day}-{n:03d}" in ids:
                n += 1
            c["id"] = f"{day}-{n:03d}"
            data = {k: v for k, v in c.items() if k not in ("id", "status")}
            try:
                sb("POST", "/rest/v1/cases", {"id": c["id"], "status": c["status"], "data": data},
                   {"Prefer": "return=minimal"})
                return c
            except ApiError as e:
                if (e.detail or {}).get("code") != 409:  # 동시에 같은 번호를 잡았으면 다음 번호로
                    raise
        raise ApiError(503, "접수번호를 만들지 못했습니다. 다시 시도해 주세요")

    def delete(self, cid):
        sb("DELETE", f"/rest/v1/cases?id=eq.{q(cid)}", headers={"Prefer": "return=minimal"})


DB = Store()


def add_event(c, what, detail=""):
    c.setdefault("history", []).append({"at": now(), "what": what, "detail": detail})


# ------------------------------------------------------------- 서류 저장소
def obj_path(cid, stored):
    return f"{q(cid)}/{q(stored)}"


def storage_upload_url(path):
    res = sb("POST", f"/storage/v1/object/upload/sign/{BUCKET}/{path}", {}, {"x-upsert": "true"})
    return f"{SUPABASE_URL}/storage/v1{res['url']}"


def storage_download_url(path, expires=3600):
    res = sb("POST", f"/storage/v1/object/sign/{BUCKET}/{path}", {"expiresIn": expires})
    return f"{SUPABASE_URL}/storage/v1{res.get('signedURL') or res.get('signedUrl')}"


def storage_get(path):
    try:
        return sb("GET", f"/storage/v1/object/{BUCKET}/{path}", timeout=60, raw=True)
    except ApiError as e:
        if (e.detail or {}).get("code") in (400, 404):
            raise ApiError(404, "저장된 서류를 찾지 못했습니다. 서류를 다시 올려 주세요")
        raise


def storage_delete(paths):
    if paths:
        try:
            sb("DELETE", f"/storage/v1/object/{BUCKET}", {"prefixes": paths})
        except ApiError:
            pass  # 파일 정리가 실패해도 건 처리는 계속


# ======================================================== Upstage 호출 ====
USE_PROJECT = bool(PROJECT_ID)


def upstage(method, path, body=None, headers=None, timeout=60):
    """프로젝트 헤더를 붙여 보냈는데 403/404면, 워크플로우가 프로젝트 밖(개인 작업공간)에 있는
    경우라 헤더 없이 한 번 더 보낸다. 성공하면 이후 요청은 헤더 없이 보낸다."""
    global USE_PROJECT
    status, res = _upstage(method, path, body, headers, timeout, USE_PROJECT)
    if USE_PROJECT and status in (403, 404) and path.startswith("/responses"):
        s2, r2 = _upstage(method, path, body, headers, timeout, False)
        if s2 < 300:
            USE_PROJECT = False
            print("  알림: 워크플로우가 프로젝트 밖에 있어 x-project-id 없이 호출합니다")
            return s2, r2
    return status, res


def _upstage(method, path, body, headers, timeout, use_project):
    h = {"Authorization": f"Bearer {API_KEY}"}
    if use_project:
        h["x-project-id"] = PROJECT_ID
    h.update(headers or {})
    req = urllib.request.Request(API_BASE + path, data=body, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as r:
            return r.status, json.loads(r.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"error": raw[:500]}
    except urllib.error.URLError as e:
        raise ApiError(502, f"Upstage 서버에 연결하지 못했습니다: {e.reason}")


def api_error_text(status, res):
    err = res.get("error") if isinstance(res, dict) else None
    msg = err.get("message") if isinstance(err, dict) else (err or res)
    if status == 401:
        return "API 키가 올바르지 않습니다 (환경변수 UPSTAGE_API_KEY 확인)"
    if status == 403:
        return "이 키로 워크플로우에 접근할 권한이 없습니다 (UPSTAGE_PROJECT_ID 확인)"
    if status == 404:
        return ("워크플로우를 찾지 못했습니다 (AGENT_ID / CONFIG_ID 확인. 새 워크플로우가 API 키의 프로젝트"
                " '웸반야마' 밖에 있으면 Studio에서 프로젝트로 옮겨 주세요)")
    if status == 429:
        return "요청이 많아 잠시 거절되었습니다. 잠시 뒤 '다시 검수'를 눌러 주세요"
    return f"Upstage 오류 {status}: {str(msg)[:200]}"


def upload_file(name: str, data: bytes, ctype: str) -> str:
    boundary = "----wembanyama" + uuid.uuid4().hex
    parts = [
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"purpose\"\r\n\r\nuser_data\r\n".encode(),
        (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{urllib.parse.quote(name)}\"\r\n"
         f"Content-Type: {ctype}\r\n\r\n").encode() + data + b"\r\n",
        f"--{boundary}--\r\n".encode(),
    ]
    status, res = 0, {}
    for attempt in range(3):
        status, res = upstage("POST", "/files", b"".join(parts),
                              {"Content-Type": f"multipart/form-data; boundary={boundary}"}, timeout=45)
        if status < 300:
            return res["id"]
        if status not in (429, 500, 502, 503):
            break
        time.sleep(2 * (attempt + 1))
    raise ApiError(502, "서류 업로드 실패 — " + api_error_text(status, res))


def create_job(file_ids, wait_sec=25):
    """업로드 직후 파일 변환 중이면 409 → 잠시 뒤 다시. wait_sec 안에 안 되면 None (다음 advance 에서 재시도)."""
    content = [{"type": "input_file", "file_id": f} for f in file_ids]
    body = {"model": AGENT_ID, "include": ["all"], "input": [{"role": "user", "content": content}]}
    if CONFIG_ID:
        body["config_id"] = CONFIG_ID
    data = json.dumps(body).encode()
    deadline = time.time() + wait_sec
    while True:
        status, res = upstage("POST", "/responses", data, {"Content-Type": "application/json"}, timeout=30)
        if status < 300:
            return res
        if status not in (409, 429):
            raise ApiError(502, "워크플로우 실행 실패 — " + api_error_text(status, res))
        if time.time() > deadline:
            return None
        time.sleep(3)


def merge_pdfs(blobs):
    """PDF가 여러 개면 pypdf(있을 때만)로 하나로 합친다. 보통은 브라우저에서 이미 합쳐서 온다."""
    if len(blobs) < 2 or not all(f["name"].lower().endswith(".pdf") for f, _ in blobs):
        return None
    try:
        from pypdf import PdfReader, PdfWriter
    except ImportError:
        return None
    try:
        w = PdfWriter()
        for _, data in blobs:
            w.append(PdfReader(io.BytesIO(data)))
        buf = io.BytesIO()
        w.write(buf)
        return buf.getvalue()
    except Exception:
        return None


def get_job(job_id: str) -> dict:
    status, res = upstage("GET", f"/responses/{urllib.parse.quote(job_id)}?include[]=all", timeout=20)
    if status >= 300:
        raise ApiError(502, "실행 상태 조회 실패 — " + api_error_text(status, res))
    return res


# ================================================== 결과 정리(정규화) ====
CITE = re.compile(r"【[^】]*】")
FENCE = re.compile(r"^```(?:json)?\s*|\s*```$")
FOLLOW_UP = ("지급전표_요약", "공급사_클레임_초안", "담당자_확인_요청")
JUDGE = "3way_매칭_판정"      # 판정 노드: decision·reason_codes·items의 기준
CALC = "품목_대조_계산"       # 판정 앞 계산 노드: 숫자 비교만 내므로 판정 결과로 쓰지 않음
DECISIONS = ("지급승인", "지급보류", "검토필요")


def parse_json(text):
    """JSON 문자열을 dict/list 로. 실제 API는 판정 JSON을 문자열로 한 번 더 감싸서
    ("\"{\\\"po_number\\\": ...}\"") 보내므로, 결과가 문자열이면 다시 풀어 본다."""
    v = text
    for _ in range(3):
        if isinstance(v, (dict, list)):
            return v
        if not isinstance(v, str):
            return None
        t = FENCE.sub("", v.strip())
        try:
            v = json.loads(t)
            continue
        except Exception:
            fixed = repair_json(t)
            if fixed is not None:
                v = fixed
                continue
            m = re.search(r"\{.*\}", t, re.S)  # 앞뒤에 설명이 붙은 경우
            if not m:
                return v if isinstance(v, (dict, list)) else None
            try:
                v = json.loads(m.group(0))
            except Exception:
                return None
    return v if isinstance(v, (dict, list)) else None


def repair_json(t: str):
    """모델이 마지막 닫는 괄호(} 또는 ])를 빠뜨린 출력을 고쳐 읽는다.
    문자열 밖의 괄호 짝을 세어 모자란 만큼만 뒤에 붙여 본다."""
    i = t.find("{")
    if i < 0:
        return None
    t = CITE.sub("", t[i:]).rstrip()
    stack, ins, esc = [], False, False
    for ch in t:
        if ins:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                ins = False
        elif ch == '"':
            ins = True
        elif ch in "{[":
            stack.append("}" if ch == "{" else "]")
        elif ch in "}]" and stack:
            stack.pop()
    if ins or not stack:
        return None
    try:
        return json.loads(t + "".join(reversed(stack)))
    except Exception:
        return None


def clean(d: dict) -> dict:
    d = dict(d)
    for k in ("po_number", "decision", "exception_type", "message"):
        if isinstance(d.get(k), str):
            d[k] = CITE.sub("", d[k]).strip()
    if isinstance(d.get("reason_codes"), str):
        d["reason_codes"] = [s.strip() for s in d["reason_codes"].split(",") if s.strip()]
    return d


def normalize(job: dict) -> dict:
    """Agents API 응답(output = 단계별 결과)을 화면용 구조로 바꾼다.
    - 단계 이름은 output[].model (예: 'Instruct - 지급전표_요약', 'Validate - 서류_완비성검증')
    - 판정 JSON은 content[].text 에 문자열로 한 번 더 감싸여 온다
    - Validate 결과는 text 가 '"yellow"' 뿐이고 checks 는 content[].additional_values 에 있다"""
    steps, decisions, validate = [], [], None
    for i, item in enumerate(job.get("output") or []):
        name = str(item.get("model") or item.get("name") or f"step_{i + 1}")
        contents = [c for c in (item.get("content") or []) if isinstance(c, dict)]
        texts = []
        for c in contents:
            text = c.get("text") or ""
            texts.append(text if isinstance(text, str) else json.dumps(text, ensure_ascii=False))
            parsed = parse_json(text)
            extra = parse_json(c.get("additional_values")) or {}
            if CALC in name:
                pass  # 계산 노드 출력(rows·amounts·suggested_codes)은 판정이 아님
            elif isinstance(parsed, dict) and "decision" in parsed:
                decisions.append((name, clean(parsed)))
            elif isinstance(extra, dict) and ("checks" in extra or "verdict" in extra):
                validate = extra
            elif isinstance(parsed, dict) and ("checks" in parsed or "verdict" in parsed):
                validate = parsed
        item_extra = parse_json(item.get("additional_values"))
        if validate is None and isinstance(item_extra, dict) and "checks" in item_extra:
            validate = item_extra
        steps.append({"name": name, "type": item.get("step_type"), "preview": " | ".join(texts)[:600]})

    final = None
    if decisions:
        named = [d for n, d in decisions if any(f in n for f in FOLLOW_UP)]
        with_po = [d for _, d in decisions if d.get("po_number")]
        final = dict((named or with_po or [d for _, d in decisions])[-1])
        judged = [d for n, d in decisions if JUDGE in n]
        judge = judged[-1] if judged else decisions[0][1]
        for k in ("po_number", "decision", "exception_type", "reason_codes", "items"):
            # 판정 노드 값이 기준. 후속 노드는 message(전표 요약·클레임 초안·확인 요청)만 쓴다
            if judge.get(k) not in (None, "", []):
                final[k] = judge[k]
        if final.get("decision") not in DECISIONS:  # 모르는 값이면 사람에게
            final["decision_raw"] = final.get("decision")
            final["decision"] = "검토필요"
    v = None
    if isinstance(validate, dict):
        v = {"verdict": validate.get("verdict") or validate.get("validation_verdict"),
             "checks": [{k: c.get(k) for k in ("name", "severity", "passed", "reason")}
                        for c in (validate.get("checks") or []) if isinstance(c, dict)],
             "reason": validate.get("validation_reason") or validate.get("reason")}
    return {"steps": steps, "validate": v, "result": final}


# ============================================== 검수 진행 (advance) ====
def error_message(e):
    return e.message if isinstance(e, ApiError) else f"서버 오류: {e}"


def fail(c, e, expect):
    msg = error_message(e)
    c.update(status="error", error=msg, job_id=None, upload_ids=None)
    add_event(c, "처리 오류", msg)
    try:
        DB.save(c, expect=expect)
    except Exception as e2:
        print("  오류 저장 실패:", c["id"], e2)


def start_case(c):
    """queued → uploading(잠금) → Upstage 업로드 + 워크플로우 실행 → running"""
    c["status"], c["claimed_at"] = "uploading", time.time()
    c["started_at"] = c.get("started_at") or now()
    if not DB.save(c, expect="queued"):
        return  # 다른 요청이 먼저 가져감
    try:
        if not API_KEY:
            raise ApiError(400, "API 키가 설정되지 않았습니다 (환경변수 UPSTAGE_API_KEY)")
        ids = c.get("upload_ids")
        if not ids:
            blobs = []
            for f in c["files"]:
                data = storage_get(obj_path(c["id"], f["stored"]))
                if f["name"].lower().endswith(".pdf") and not data.startswith(b"%PDF"):
                    raise ApiError(415, f"{f['name']}: PDF 파일이 아니거나 손상되었습니다")
                blobs.append((f, data))
            merged = merge_pdfs(blobs)
            if merged:
                ids = [upload_file(f"{c['id']}_합본.pdf", merged, "application/pdf")]
            else:
                ids = [upload_file(f["name"], data, f["type"]) for f, data in blobs]
            c["upload_ids"] = ids
            DB.save(c, expect="uploading")
        job = create_job(ids)
        if job is None:  # 아직 파일 변환 중 → 다음 차례에 다시
            c["retries"] = c.get("retries", 0) + 1
            if c["retries"] > 8:
                raise ApiError(504, "Upstage 에서 서류 변환이 끝나지 않았습니다. '다시 검수'를 눌러 주세요")
            c["status"] = "queued"
            DB.save(c, expect="uploading")
            return
        c.update(job_id=job["id"], status="running", run_started=time.time(), polled_at=0)
        add_event(c, "AI 검수 시작", f"설정 #{CONFIG_ID}")
        DB.save(c, expect="uploading")
    except Exception as e:
        fail(c, e, "uploading")


def poll_case(c):
    """running 건의 Upstage 상태를 한 번 확인한다. 끝났으면 결과 저장."""
    c["polled_at"] = time.time()
    try:
        job = get_job(c["job_id"])
        st = job.get("status")
        t0 = c.get("run_started") or time.time()
        if st == "completed":
            n = normalize(job)
            if not n["result"]:
                DB.save_raw(c["id"], job)
                raise ApiError(502, "워크플로우는 끝났지만 판정 결과를 찾지 못했습니다 (처리 로그 확인)")
            elapsed = round(time.time() - t0)
            r = n["result"]
            c.update(status="done", result=r, validate=n["validate"], steps=n["steps"], error=None,
                     finished_at=now(), elapsed=elapsed)
            add_event(c, f"AI 1차 판정: {r.get('decision')}",
                      f"{r.get('exception_type', '')} · {', '.join(r.get('reason_codes') or []) or '사유 없음'} · {elapsed}초")
            if DB.save(c, expect="running"):
                DB.save_raw(c["id"], job)
            return
        if st in ("failed", "cancelled", "incomplete"):
            DB.save_raw(c["id"], job)
            err = job.get("error") or job.get("failure_message") or st
            raise ApiError(502, f"워크플로우 실행 실패: {err if isinstance(err, str) else json.dumps(err, ensure_ascii=False)[:200]}")
        if time.time() - t0 > JOB_TIMEOUT_SEC:
            raise ApiError(504, f"{JOB_TIMEOUT_SEC // 60}분 안에 끝나지 않았습니다. '다시 검수'를 눌러 주세요")
        DB.save(c, expect="running")
    except Exception as e:
        fail(c, e, "running")


def advance():
    cases = DB.query("status=in.(queued,uploading,running)", order="created_at.asc,id.asc")
    t = time.time()
    for c in cases:  # 올리다 함수가 끊긴 건은 다시 대기열로
        if c["status"] == "uploading" and t - (c.get("claimed_at") or 0) > STALE_UPLOAD_SEC:
            c["status"] = "queued"
            if DB.save(c, expect="uploading"):
                add_event(c, "업로드 재시도", "이전 업로드가 끊겨 다시 보냅니다")
                DB.save(c, expect="queued")
    active = sum(1 for c in cases if c["status"] in ("uploading", "running"))
    tasks = [(start_case, c) for c in [c for c in cases if c["status"] == "queued"][:max(0, MAX_ACTIVE - active)]]
    tasks += [(poll_case, c) for c in cases if c["status"] == "running" and t - (c.get("polled_at") or 0) >= POLL_SEC]
    if tasks:
        with ThreadPoolExecutor(max_workers=min(8, len(tasks))) as ex:
            list(ex.map(lambda ft: ft[0](ft[1]), tasks))
    return {"active": len(cases), "worked": len(tasks)}


# ================================================================ 출력 ====
def summary(c):
    r = c.get("result") or {}
    return {k: c.get(k) for k in ("id", "title", "created_at", "status", "error", "elapsed", "review", "finished_at",
                                  "run_started", "file_count", "doc_count")} | {
        "po_number": r.get("po_number"), "decision": r.get("decision"), "exception_type": r.get("exception_type"),
        "reason_codes": r.get("reason_codes") or [], "amount": billed_total(r), "pay_date": pay_date(r),
        "item_count": len(r.get("items") or []), "validate": (c.get("validate") or {}).get("verdict"),
        "server_now": time.time()}


def billed_total(r):
    """전표 금액: AI 메시지에 적힌 공급가액·세액·합계를 우선 쓰고, 없으면 품목으로 계산."""
    s = 0
    for i in (r or {}).get("items") or []:
        try:
            s += float(i.get("billed_qty") or 0) * float(i.get("billed_unit_price") or 0)
        except (TypeError, ValueError):
            pass
    msg = (r or {}).get("message") or ""

    def find(label):
        m = re.search(label + r"\s*[:：]?\s*([\d,]+)\s*원", msg)
        return int(m.group(1).replace(",", "")) if m else None

    supply = find("공급가액") or round(s)
    tax = find("세액")
    total = find("합계")
    if tax is None:
        tax = (total - supply) if total else round(supply * 0.1)
    if total is None:
        total = supply + tax
    return {"supply": supply, "tax": tax, "total": total}


def pay_date(r):
    m = re.search(r"지급\s*예정일\s*[:：]?\s*(\d{4}-\d{2}-\d{2})", (r or {}).get("message") or "")
    return m.group(1) if m else None


def vouchers_csv(cases):
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(["접수번호", "발주번호", "공급가액", "세액", "합계", "지급예정일", "AI 판정", "사유", "담당자 처리", "처리 일시", "메모"])
    for c in cases:
        if not c.get("result"):
            continue
        r, rv, t = c["result"], c.get("review") or {}, billed_total(c["result"])
        w.writerow([c["id"], r.get("po_number"), t["supply"], t["tax"], t["total"], pay_date(r) or "",
                    r.get("decision"), ", ".join(r.get("reason_codes") or []), rv.get("action", "미처리"),
                    rv.get("at", ""), rv.get("memo", "")])
    return ("﻿" + out.getvalue()).encode("utf-8")  # 엑셀에서 한글이 깨지지 않게 BOM


# ============================================================ 웹 서버 ====
class handler(BaseHTTPRequestHandler):  # Vercel 은 이 이름(handler)의 클래스를 찾는다
    server_version = "wembanyama/3.0"

    def log_message(self, fmt, *args):
        line = str(args[0]) if args else ""
        if line.startswith("GET /api/cases") or "/api/advance" in line:
            return  # 화면 갱신 조회는 로그에서 뺀다
        print("  " + fmt % args)

    def send_body(self, body: bytes, ctype: str, status=200, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, obj, status=200):
        self.send_body(json.dumps(obj, ensure_ascii=False).encode(), "application/json; charset=utf-8", status)

    def redirect(self, url):
        self.send_response(302)
        self.send_header("Location", url)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def read_json(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 1024 * 1024:
            raise ApiError(413, "요청이 너무 큽니다")
        try:
            return json.loads(self.rfile.read(n) if n > 0 else b"{}") or {}
        except Exception:
            raise ApiError(400, "요청 형식이 잘못되었습니다")

    def route(self, method):
        u = urllib.parse.urlparse(self.path)
        p, qs = u.path, urllib.parse.parse_qs(u.query)
        # Vercel 은 /api/* 를 /api/index 로 다시 보내며 원래 경로를 __path 로 붙여 준다 (vercel.json)
        orig = (qs.pop("__path", None) or [None])[0]
        if orig is not None:
            p = "/api/" + orig.lstrip("/")
        try:
            return self.dispatch(method, p, qs)
        except ApiError as e:
            return self.send_json({"detail": e.message, "extra": e.detail}, e.status)
        except Exception as e:  # 예상 못 한 오류도 JSON 으로
            print("  서버 오류:", repr(e))
            return self.send_json({"detail": f"서버 오류: {e}"}, 500)

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_DELETE(self):
        self.route("DELETE")

    def dispatch(self, method, p, qs):
        m = re.fullmatch(r"/api/cases/([\w\-]+)(?:/([\w\-]+))?(?:/(\d+))?", p)
        if method == "GET":
            if p == "/api/status":
                return self.send_json({"api_ready": bool(API_KEY), "storage_ready": sb_ready(),
                                       "agent_id": AGENT_ID, "config_id": CONFIG_ID})
            if p == "/api/cases":
                return self.send_json([summary(c) for c in DB.query("status=neq.draft")])
            if p == "/api/export/vouchers.csv":
                ids = [i for i in (qs.get("ids") or [""])[0].split(",") if re.fullmatch(r"[\w\-]+", i)]
                cases = DB.query(f"id=in.({','.join(q(i) for i in ids)})") if ids else []
                order = {cid: k for k, cid in enumerate(ids)}
                cases.sort(key=lambda c: order.get(c["id"], 0))
                name = urllib.parse.quote(f"지급전표_{datetime.now(KST):%Y%m%d_%H%M}.csv")
                return self.send_body(vouchers_csv(cases), "text/csv; charset=utf-8",
                                      extra={"Content-Disposition": f"attachment; filename*=UTF-8''{name}"})
            if m and not m.group(2):
                c = DB.get(m.group(1))
                return self.send_json(c | {"summary": summary(c)})
            if m and m.group(2) == "file":  # 원본 서류: Storage 서명 URL 로 보냄 (응답 크기 제한 회피)
                c = DB.get(m.group(1))
                k = int(m.group(3) or 0)
                if k >= len(c["files"]):
                    raise ApiError(404, "없는 파일")
                return self.redirect(storage_download_url(obj_path(c["id"], c["files"][k]["stored"])))
            if m and m.group(2) == "raw":
                raw = DB.get_raw(m.group(1))
                if not raw:
                    raise ApiError(404, "처리 로그가 아직 없습니다")
                return self.send_json(raw)
            raise ApiError(404, "없는 주소", {"path": p})

        if method == "POST":
            if p == "/api/advance":  # 화면이 주기적으로 부름: 대기 건 시작 + 실행 중 건 상태 확인
                return self.send_json(advance())
            if p == "/api/cases":  # 새 건 만들기 (파일은 이어서 /files 로 올림)
                body = self.read_json()
                c = DB.create({"status": "draft", "title": (body.get("title") or "")[:120], "created_at": now(),
                               "files": [], "file_count": 0, "doc_count": body.get("doc_count"),
                               "history": [], "review": None})
                return self.send_json({"id": c["id"]})
            if not m:
                raise ApiError(404, "없는 주소")
            cid, action = m.group(1), m.group(2)
            c = DB.get(cid)
            if action == "files":  # 파일 1개 등록 → 브라우저가 받은 upload_url 로 Storage 에 직접 올림
                name = Path((qs.get("name") or ["document.pdf"])[0]).name
                ext = Path(name).suffix.lower()
                size = int((qs.get("size") or ["0"])[0] or 0)
                if ext not in ALLOWED_EXT:
                    raise ApiError(415, f"{ext or '확장자 없음'} 형식은 받을 수 없습니다 (PDF·이미지·Office 문서)")
                if size <= 0:
                    raise ApiError(400, "빈 파일입니다")
                if size > MAX_FILE_MB * 1024 * 1024:
                    raise ApiError(413, f"파일이 너무 큽니다 (최대 {MAX_FILE_MB}MB)")
                if qs.get("replace"):  # 재검수용 서류 교체: 기존 파일을 비운다 (첫 파일에서만)
                    if c.get("status") in RUNNING:
                        raise ApiError(409, "검수 중에는 서류를 바꿀 수 없습니다")
                    storage_delete([obj_path(cid, f["stored"]) for f in c.get("files") or []])
                    c["files"], c["replacing"] = [], True
                elif c.get("status") != "draft" and not c.get("replacing"):
                    raise ApiError(409, "이미 접수된 건에는 서류를 더할 수 없습니다 ('서류 바꿔 다시 검수'를 쓰세요)")
                stored = f"{len(c['files']) + 1:02d}{ext}"
                ctype = mimetypes.guess_type(name)[0] or "application/octet-stream"
                url = storage_upload_url(obj_path(cid, stored))
                c["files"].append({"name": name, "stored": stored, "size": size, "type": ctype})
                c["file_count"] = len(c["files"])
                DB.save(c)
                return self.send_json({"ok": True, "files": len(c["files"]), "upload_url": url, "content_type": ctype})
            if action in ("submit", "rerun"):
                if not c["files"]:
                    raise ApiError(400, "서류가 없습니다")
                if not API_KEY:
                    raise ApiError(400, "API 키가 설정되지 않아 검수를 시작할 수 없습니다")
                if c.get("status") in RUNNING:
                    raise ApiError(409, "이미 검수 중입니다")
                body = self.read_json()
                if action == "rerun":
                    if c.get("result"):
                        c.setdefault("previous", []).append({"at": c.get("finished_at"), "result": c["result"],
                                                             "review": c.get("review")})
                    c.update(result=None, validate=None, steps=None, review=None, elapsed=None)
                    add_event(c, "다시 검수 요청", body.get("reason") or "")
                else:
                    files = ", ".join(f["name"] for f in c["files"])
                    add_event(c, "서류 접수", f"{len(c['files'])}개 파일 · {files}")
                prev = c["status"]
                c.update(status="queued", job_id=None, error=None, run_started=None, replacing=False,
                         upload_ids=None, retries=0, claimed_at=None, polled_at=None, started_at=None)
                if not DB.save(c, expect=prev):
                    raise ApiError(409, "다른 곳에서 먼저 처리했습니다. 화면을 새로 고쳐 주세요")
                return self.send_json({"ok": True})
            if action == "review":  # 담당자 최종 처리
                body = self.read_json()
                act = body.get("action")
                if act not in ("지급 확정", "지급 보류"):
                    raise ApiError(400, "처리 값이 잘못되었습니다")
                memo = (body.get("memo") or "").strip()

                def do_review(c):
                    if c.get("status") != "done":
                        raise ApiError(409, "AI 판정이 끝난 건만 처리할 수 있습니다")
                    ai = {"지급승인": "지급 확정", "지급보류": "지급 보류"}.get((c.get("result") or {}).get("decision"))
                    if ai != act and not memo:
                        raise ApiError(400, "AI 판정과 다르게 처리할 때는 사유를 적어 주세요")
                    c["review"] = {"action": act, "memo": memo, "at": now(), "override": ai != act,
                                   "checked": body.get("checked") or []}
                    add_event(c, f"담당자 처리: {act}", memo)
                return self.send_json(DB.mutate(cid, do_review))
            if action == "unreview":
                def do_unreview(c):
                    c["review"] = None
                    add_event(c, "담당자 처리 취소")
                return self.send_json(DB.mutate(cid, do_unreview))
            if action == "event":  # 메일 열기·복사 등 후속 업무 기록
                body = self.read_json()
                DB.mutate(cid, lambda c: add_event(c, (body.get("what") or "")[:60], (body.get("detail") or "")[:300]))
                return self.send_json({"ok": True})
            raise ApiError(404, "없는 주소")

        if method == "DELETE" and m and not m.group(2):
            c = DB.get(m.group(1))
            if c.get("status") in ("uploading", "running"):
                raise ApiError(409, "검수 중인 건은 지울 수 없습니다")
            storage_delete([obj_path(c["id"], f["stored"]) for f in c.get("files") or []])
            DB.delete(c["id"])
            return self.send_json({"ok": True})
        raise ApiError(404, "없는 주소", {"path": p})
