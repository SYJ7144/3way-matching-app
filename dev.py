"""로컬 개발용 서버:  python3 dev.py  →  http://127.0.0.1:8000

Vercel 과 같은 코드(api/index.py)로 /api/* 를 처리하고, 화면은 public/ 에서 내보냅니다.
.env 에 Upstage 키와 Supabase 값을 넣어야 합니다 (.env.example 참고).
"""
import mimetypes
import os
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

from api.index import CONFIG_ID, API_KEY, sb_ready, handler as ApiHandler

PUBLIC = (Path(__file__).resolve().parent / "public").resolve()
PORT = int(os.getenv("PORT", "8000"))


class DevHandler(ApiHandler):
    def route(self, method):
        if self.path.startswith("/api/"):
            return super().route(method)
        rel = self.path.split("?", 1)[0].lstrip("/") or "index.html"
        target = (PUBLIC / rel).resolve()
        if method != "GET" or not str(target).startswith(str(PUBLIC)) or not target.is_file():
            return self.send_json({"detail": "없는 페이지"}, 404)
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        return self.send_body(target.read_bytes(), ctype)


if __name__ == "__main__":
    print(f"\n  웸반야마 지급검수 (개발용)  →  http://127.0.0.1:{PORT}")
    print(f"  Upstage: {'키 있음 · 설정 #' + CONFIG_ID if API_KEY else '키 없음 (.env 의 UPSTAGE_API_KEY)'}")
    print(f"  Supabase: {'연결 설정 있음' if sb_ready() else '설정 없음 (.env 의 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)'}")
    print("  끄려면 Ctrl+C\n")
    if os.getenv("NO_BROWSER") != "1":
        threading.Timer(1.0, lambda: __import__("webbrowser").open(f"http://127.0.0.1:{PORT}")).start()
    try:
        ThreadingHTTPServer(("127.0.0.1", PORT), DevHandler).serve_forever()
    except KeyboardInterrupt:
        print("\n  종료합니다.")
