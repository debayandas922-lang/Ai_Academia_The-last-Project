import logging
import os
import sqlite3
import base64
import errno
import hashlib
import hmac
import json
import re
import secrets
import socket
import sys
import time
from contextlib import asynccontextmanager, contextmanager
from datetime import date, datetime, timedelta, timezone
from typing import Literal
from urllib.parse import urlsplit
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator
from starlette.exceptions import HTTPException as StarletteHTTPException
from dotenv import load_dotenv

import database
import rbac

logger = logging.getLogger("tasklane")
PROJECT_DIR = os.path.dirname(os.path.abspath(__file__))
load_dotenv(os.path.join(PROJECT_DIR, ".env"), override=False)
SESSION_COOKIE = "tasklane_session"
SESSION_SECONDS = 60 * 60 * 24 * 7
PASSWORD_ITERATIONS = 310_000
TASK_PERMISSIONS = set(rbac.TASK_PERMISSIONS)
ENV_LOGIN_PREFIXES = (
    "ADMIN_EMAIL=",
    "ADMIN_PASSWORD=",
    "MANAGER_EMAIL=",
    "MANAGER_PASSWORD=",
    "TASKLANE_ADMIN_EMAIL=",
    "TASKLANE_ADMIN_PASSWORD=",
    "TASKLANE_MANAGER_EMAIL=",
    "TASKLANE_MANAGER_PASSWORD=",
)


def strip_env_assignment(value):
    """Accept a complete known .env assignment pasted into a login field."""
    if not isinstance(value, str):
        return value
    trimmed = value.strip()
    uppercase = trimmed.upper()
    for prefix in ENV_LOGIN_PREFIXES:
        if uppercase.startswith(prefix):
            return trimmed[len(prefix):].strip()
    return value

session_secret = os.getenv("TASKLANE_SECRET_KEY")
if not session_secret:
    raise RuntimeError(
        "TASKLANE_SECRET_KEY must be set in the project's .env file."
    )
SESSION_SECRET = session_secret.encode("utf-8")

database_path = os.getenv("TASKLANE_DB_PATH")
if database_path:
    database.DB_FILE = (
        database_path
        if os.path.isabs(database_path)
        else os.path.abspath(os.path.join(PROJECT_DIR, database_path))
    )

@contextmanager
def database_connection():
    conn = database.connect()
    try:
        yield conn
    finally:
        conn.close()


def initialize_task_history():
    with database_connection() as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS task_history ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, "
            "task_id INTEGER NOT NULL, "
            "status TEXT, "
            "action TEXT NOT NULL CHECK (action IN ('created', 'moved', 'deleted')), "
            "created_at TEXT NOT NULL DEFAULT "
            "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_task_history_created "
            "ON task_history (created_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_task_history_task "
            "ON task_history (task_id, created_at DESC, id DESC)"
        )
        if conn.execute("SELECT 1 FROM task_history LIMIT 1").fetchone() is None:
            tasks = conn.execute(
                "SELECT id, status, created_at FROM tasks"
            ).fetchall()
            conn.executemany(
                "INSERT INTO task_history (task_id, status, action, created_at) "
                "VALUES (?, ?, 'created', ?)",
                [
                    (task["id"], task["status"], task["created_at"])
                    for task in tasks
                ],
            )
        conn.commit()


def now_utc():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace(
        "+00:00", "Z"
    )


def hash_password(password):
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt, PASSWORD_ITERATIONS
    )
    return f"pbkdf2_sha256${PASSWORD_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(password, encoded):
    try:
        algorithm, rounds_text, salt_text, digest_text = encoded.split("$")
        rounds = int(rounds_text)
        if algorithm != "pbkdf2_sha256" or not 100_000 <= rounds <= 1_000_000:
            return False
        expected = bytes.fromhex(digest_text)
        actual = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), bytes.fromhex(salt_text), rounds
        )
    except (AttributeError, ValueError):
        return False
    return hmac.compare_digest(actual, expected)


def decode_user(row):
    if row is None:
        return None
    user = dict(row)
    try:
        user["permissions"] = json.loads(user["permissions"])
    except (KeyError, json.JSONDecodeError, TypeError):
        user["permissions"] = []
    return user


def get_user_by_email(email):
    with database_connection() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE email = ? COLLATE NOCASE", (email,)
        ).fetchone()
    return decode_user(row)


def get_user_by_id(user_id):
    with database_connection() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    return decode_user(row)


def create_user(email, password_hash):
    with database_connection() as conn:
        try:
            cursor = conn.execute(
                "INSERT INTO users (email, password_hash, role, permissions) "
                "VALUES (?, ?, 'viewer', '[]')",
                (email, password_hash),
            )
            conn.commit()
        except sqlite3.IntegrityError:
            conn.rollback()
            return None
    return cursor.lastrowid


def effective_permissions(user):
    return rbac.permissions_for(user["role"], user.get("permissions", []))


def public_user(user):
    return {
        "id": user["id"],
        "email": user["email"],
        "role": user["role"],
        "permissions": effective_permissions(user),
        "created_at": user.get("created_at"),
    }


def has_permission(user, permission):
    return permission in effective_permissions(user)


def bootstrap_admin():

    email = os.getenv("TASKLANE_ADMIN_EMAIL", os.getenv("ADMIN_EMAIL", "")).strip()
    password = os.getenv("TASKLANE_ADMIN_PASSWORD", os.getenv("ADMIN_PASSWORD", ""))
    if not email and not password:
        logger.warning(
            "No administrator configured. Set TASKLANE_ADMIN_EMAIL/TASKLANE_ADMIN_PASSWORD "
            "(or ADMIN_EMAIL/ADMIN_PASSWORD) before startup to enable access management."
        )
        return
    if not email or not password:
        raise RuntimeError(
            "Set both TASKLANE_ADMIN_EMAIL and TASKLANE_ADMIN_PASSWORD."
        )
    try:
        email = LoginInput(email=email, password=password).email
    except ValidationError as exc:
        raise RuntimeError("TASKLANE_ADMIN_EMAIL must be valid.") from exc
    if len(password) < 5:
        raise RuntimeError("TASKLANE_ADMIN_PASSWORD must be at least 5 characters.")
    provision_configured_account(email, password, "admin")


def bootstrap_manager():
    email = os.getenv("TASKLANE_MANAGER_EMAIL", os.getenv("MANAGER_EMAIL", "")).strip()
    password = os.getenv("TASKLANE_MANAGER_PASSWORD", os.getenv("MANAGER_PASSWORD", ""))
    if not email and not password:
        return
    if not email or not password:
        raise RuntimeError(
            "Set both TASKLANE_MANAGER_EMAIL and TASKLANE_MANAGER_PASSWORD."
        )
    try:
        email = LoginInput(email=email, password=password).email
    except ValidationError as exc:
        raise RuntimeError("TASKLANE_MANAGER_EMAIL must be valid.") from exc
    if len(password) < 5:
        raise RuntimeError("TASKLANE_MANAGER_PASSWORD must be at least 5 characters.")
    admin_email = os.getenv("TASKLANE_ADMIN_EMAIL", os.getenv("ADMIN_EMAIL", "")).strip().lower()
    if email == admin_email:
        raise RuntimeError("Manager and administrator emails must be different.")
    provision_configured_account(email, password, "manager")


def provision_configured_account(email, password, role):
    with database_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        existing = conn.execute(
            "SELECT id FROM users WHERE email = ? COLLATE NOCASE", (email,)
        ).fetchone()
        password_hash = hash_password(password)
        permissions = (
            TASK_PERMISSIONS
            if role == "admin"
            else {"view", "add"}
            if role == "manager"
            else set()
        )
        if existing:
            conn.execute(
                "UPDATE users SET role = ?, permissions = ?, password_hash = ? WHERE id = ?",
                (role, json.dumps(sorted(permissions)), password_hash, existing["id"]),
            )
        else:
            conn.execute(
                "INSERT INTO users (email, password_hash, role, permissions) VALUES (?, ?, ?, ?)",
                (email, password_hash, role, json.dumps(sorted(permissions))),
            )
        conn.commit()


def create_session_token(user_id):
    expires = int(time.time()) + SESSION_SECONDS
    payload = base64.urlsafe_b64encode(
        f"{user_id}:{expires}".encode("ascii")
    ).decode("ascii").rstrip("=")
    signature = hmac.new(
        SESSION_SECRET, payload.encode("ascii"), hashlib.sha256
    ).hexdigest()
    return f"{payload}.{signature}"


def session_user_id(token):
    if not token or not re.fullmatch(r"[A-Za-z0-9_-]+\.[a-f0-9]{64}", token):
        return None
    payload, signature = token.rsplit(".", 1)
    expected = hmac.new(
        SESSION_SECRET, payload.encode("ascii"), hashlib.sha256
    ).hexdigest()
    if not hmac.compare_digest(signature, expected):
        return None
    try:
        decoded = base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))
        user_id, expires = decoded.decode("ascii").split(":", 1)
        return int(user_id) if int(expires) > int(time.time()) else None
    except (ValueError, UnicodeDecodeError):
        return None


def require_user(request):
    user_id = session_user_id(request.cookies.get(SESSION_COOKIE))
    user = get_user_by_id(user_id) if user_id else None
    if not user:
        raise HTTPException(status_code=401, detail="Please sign in to continue.")
    return user


def require_permission(request, permission):
    user = require_user(request)
    if not has_permission(user, permission):
        raise HTTPException(status_code=403, detail="You do not have permission.")
    return user


def require_admin(request):
    user = require_user(request)
    if user["role"] != "admin":
        raise HTTPException(
            status_code=403, detail="Administrator access is required."
        )
    return user


def set_session_cookie(response, user_id, request):
    response.set_cookie(
        SESSION_COOKIE,
        create_session_token(user_id),
        max_age=SESSION_SECONDS,
        httponly=True,
        secure=request.url.scheme == "https",
        samesite="strict",
        path="/",
    )
    response.headers["Cache-Control"] = "no-store"


@asynccontextmanager
async def lifespan(_app):
    database.create_table()
    initialize_task_history()
    initialize_user_table()
    bootstrap_admin()
    bootstrap_manager()
    yield


def initialize_user_table():
    with database_connection() as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS users ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, "
            "email TEXT NOT NULL UNIQUE COLLATE NOCASE, "
            "password_hash TEXT NOT NULL, "
            "role TEXT NOT NULL DEFAULT 'viewer' "
            "CHECK (role IN ('admin', 'manager', 'viewer')), "
            "permissions TEXT NOT NULL DEFAULT '[]', "
            "created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)"
        )
        schema = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'"
        ).fetchone()["sql"].lower()
        if "'viewer'" not in schema:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                "CREATE TABLE users_replacement ("
                "id INTEGER PRIMARY KEY AUTOINCREMENT, "
                "email TEXT NOT NULL UNIQUE COLLATE NOCASE, "
                "password_hash TEXT NOT NULL, "
                "role TEXT NOT NULL DEFAULT 'viewer' "
                "CHECK (role IN ('admin', 'manager', 'viewer')), "
                "permissions TEXT NOT NULL DEFAULT '[]', "
                "created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)"
            )
            conn.execute(
                "INSERT INTO users_replacement "
                "(id, email, password_hash, role, permissions, created_at) "
                "SELECT id, email, password_hash, "
                "CASE WHEN role = 'user' THEN 'viewer' ELSE role END, "
                "permissions, created_at FROM users"
            )
            conn.execute("DROP TABLE users")
            conn.execute("ALTER TABLE users_replacement RENAME TO users")
        conn.commit()


app = FastAPI(lifespan=lifespan)
clients = {}


class TaskCreate(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    person: str = Field(min_length=1, max_length=120)
    due_at: datetime | None = None

    @field_validator("title", "person")
    @classmethod
    def validate_task_text(cls, value):
        value = value.strip()
        if not value:
            raise ValueError("This field cannot be blank.")
        return value

    @field_validator("due_at")
    @classmethod
    def normalize_due_at(cls, value):
        if value is None:
            return None
        if value.tzinfo is None:
            raise ValueError("Choose a date and time with a timezone.")
        return value.astimezone(timezone.utc)


class TaskUpdate(TaskCreate):
    pass


class TaskMove(BaseModel):
    status: Literal["todo", "doing", "done"]

class LoginInput(BaseModel):
    email: str
    password: str = Field(min_length=1, max_length=128)

    @field_validator("email")
    @classmethod
    def normalize_email(cls, value):
        normalized = strip_env_assignment(value).strip().lower()
        if len(normalized) > 254 or not re.fullmatch(
            r"[^@\s]+@[^@\s]+\.[^@\s]{2,}", normalized
        ):
            raise ValueError("Enter a valid email address.")
        return normalized

    @field_validator("password", mode="before")
    @classmethod
    def normalize_password(cls, value):
        return strip_env_assignment(value)


class SignupInput(LoginInput):
    password: str = Field(min_length=5, max_length=128)


class AccessUpdate(BaseModel):
    role: Literal["admin", "manager", "viewer"]
    permissions: list[Literal["view", "add", "edit", "move", "delete"]] = Field(
        default_factory=list
    )

    @model_validator(mode="after")
    def validate_permissions(self):
        if self.role == "manager" and "view" not in self.permissions:
            raise ValueError("Managers must have view permission.")
        if self.role != "manager" and self.permissions:
            raise ValueError("Only managers can have assigned permissions.")
        return self

@app.middleware("http")
async def measure_response_time(request, call_next):
    started = time.perf_counter()
    origin = request.headers.get("origin")
    if request.method in {"POST", "PUT", "PATCH", "DELETE"} and origin:
        origin_host = urlsplit(origin).netloc
        if not origin_host or origin_host.lower() != request.headers.get(
            "host", ""
        ).lower():
            return add_security_headers(
                add_timing_headers(
                    JSONResponse(
                        status_code=403,
                        content={"error": "Cross-site requests are not allowed."},
                    ),
                    (time.perf_counter() - started) * 1000,
                )
            )
    try:
        response = await call_next(request)
    except Exception:
        duration_ms = (time.perf_counter() - started) * 1000
        logger.exception(
            "Unhandled request error for %s %s", request.method, request.url.path
        )
        if request.url.path.startswith("/api/") or "text/html" not in request.headers.get("accept", ""):
            response = JSONResponse(
                status_code=500,
                content={"error": "An unexpected error occurred. Please try again."},
            )
        else:
            response = error_page(
                500,
                "Something went wrong",
                "Tasklane could not complete that request. Please try again.",
            )
        return add_security_headers(add_timing_headers(response, duration_ms))

    duration_ms = (time.perf_counter() - started) * 1000
    add_timing_headers(response, duration_ms)
    add_security_headers(response)
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    logger.info(
        "%s %s completed with %s in %.2f ms",
        request.method,
        request.url.path,
        response.status_code,
        duration_ms,
    )
    return response


def add_timing_headers(response, duration_ms):
    response.headers["X-Process-Time"] = f"{duration_ms / 1000:.6f}"
    response.headers["Server-Timing"] = f"app;dur={duration_ms:.2f}"
    return response


def add_security_headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; connect-src 'self' ws: wss:; "
        "img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
        "script-src 'self'; base-uri 'self'; frame-ancestors 'none'"
    )
    return response


def error_page(status_code, title, message):
    return HTMLResponse(
        status_code=status_code,
        content=(
            "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width, initial-scale=1'>"
            f"<title>{status_code} · {title} | Tasklane</title>"
            "<style>"
            "body{margin:0;min-height:100vh;display:grid;place-items:center;"
            "background:#f3f6f3;color:#17231f;font:16px/1.6 system-ui,sans-serif}"
            "main{width:min(460px,calc(100% - 40px));padding:36px;border:1px solid "
            "#dce5df;border-radius:16px;background:white;box-shadow:0 12px 36px "
            "rgb(22 46 35 / 9%)}h1{margin:0 0 10px;font-size:30px;letter-spacing:-.04em}"
            "p{color:#596961}a{display:inline-block;margin-top:12px;padding:10px 16px;"
            "border-radius:8px;background:#17684f;color:white;text-decoration:none}"
            "</style></head><body><main><h1>"
            f"{status_code} · {title}</h1><p>{message}</p>"
            "<a href='/'>Return to Tasklane</a></main></body></html>"
        ),
    )


@app.exception_handler(StarletteHTTPException)
def http_error_handler(request, exc):
    message = (
        exc.detail
        if isinstance(exc.detail, str)
        else "The request could not be completed."
    )
    wants_html = bool(
        request is not None
        and "text/html" in request.headers.get("accept", "")
    )
    if request is not None and not request.url.path.startswith("/api/") and wants_html:
        if exc.status_code == 404:
            return error_page(404, "Page not found", "That page may have moved or no longer exists.")
        if exc.status_code >= 500:
            return error_page(
                exc.status_code,
                "Something went wrong",
                "Tasklane could not complete that request. Please try again.",
            )
    return JSONResponse(
        status_code=exc.status_code,
        content={"error": message},
        headers=exc.headers,
    )


@app.exception_handler(RequestValidationError)
def validation_error_handler(_request, exc):
    errors = [
        {
            "field": ".".join(str(part) for part in error["loc"] if part != "body"),
            "message": error["msg"],
        }
        for error in exc.errors()
    ]
    return JSONResponse(
        status_code=422,
        content={"error": "Check your input and try again.", "details": errors},
    )


@app.post("/api/auth/signup")
async def signup(data: SignupInput, request: Request):
    user_id = create_user(data.email, hash_password(data.password))
    if user_id is None:
        raise HTTPException(
            status_code=409, detail="An account with this email already exists."
        )
    response = JSONResponse({"user": public_user(get_user_by_id(user_id))})
    set_session_cookie(response, user_id, request)
    return response


@app.post("/api/auth/login")
async def login(data: LoginInput, request: Request):
    user = get_user_by_email(data.email)
    if not user or not verify_password(data.password, user["password_hash"]):
        raise HTTPException(
            status_code=401, detail="Email or password is incorrect."
        )
    response = JSONResponse({"user": public_user(user)})
    set_session_cookie(response, user["id"], request)
    return response


@app.post("/api/auth/logout", status_code=204)
async def logout():
    response = Response(status_code=204)
    response.delete_cookie(
        SESSION_COOKIE, path="/", httponly=True, samesite="strict"
    )
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/api/me")
async def current_user(request: Request):
    return {"user": public_user(require_user(request))}


@app.get("/api/health")
async def health_check():
    """Identify this local listener without disclosing configuration or users."""
    return {"service": "taskman"}


def list_users():
    with database_connection() as conn:
        rows = conn.execute(
            "SELECT id, email, role, permissions, created_at "
            "FROM users ORDER BY email"
        ).fetchall()
    return [public_user(decode_user(row)) for row in rows]


@app.get("/api/admin/users")
async def admin_users(request: Request):
    require_admin(request)
    return {"users": list_users()}


@app.patch("/api/admin/users/{user_id}/access")
async def update_user_access(user_id: int, data: AccessUpdate, request: Request):
    admin = require_admin(request)
    target = get_user_by_id(user_id)
    if target is None:
        raise HTTPException(status_code=404, detail="Account not found.")
    if target["id"] == admin["id"] and data.role != "admin":
        raise HTTPException(
            status_code=409, detail="Administrators cannot change their own role."
        )
    permissions = data.permissions if data.role == "manager" else []
    with database_connection() as conn:
        conn.execute(
            "UPDATE users SET role = ?, permissions = ? WHERE id = ?",
            (data.role, json.dumps(sorted(set(permissions))), user_id),
        )
        conn.commit()
    updated = get_user_by_id(user_id)
    return {"user": public_user(updated)}


async def send_board():
    tasks = database.all_tasks()
    snapshot = {"type": "board", "tasks": tasks}
    try:
        snapshot["trends"] = task_status_trends()
    except sqlite3.Error:
        logger.exception("Task activity history could not be loaded.")
        snapshot["trends_error"] = (
            "Task activity is temporarily unavailable. The board is still ready."
        )
    for client in tuple(clients):
        user = get_user_by_id(clients.get(client))
        if user is None or not has_permission(user, "view"):
            clients.pop(client, None)
            await client.close(code=4403)
            continue
        try:
            await client.send_json(snapshot)
        except (WebSocketDisconnect, RuntimeError):
            clients.pop(client, None)


def checked_text(value, label, max_length):
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > max_length:
        raise ValueError(f"{label} must be between 1 and {max_length} characters.")
    return value.strip()


def add_board_task(title, person, due_at=None):
    created_at = now_utc()
    with database_connection() as conn:
        cursor = conn.execute(
            "INSERT INTO tasks "
            "(title, person, status, created_at, updated_at, due_at, completed_at) "
            "VALUES (?, ?, 'todo', ?, ?, ?, NULL)",
            (title, person, created_at, created_at, due_at),
        )
        task_id = cursor.lastrowid
        conn.execute(
            "INSERT INTO task_history (task_id, status, action, created_at) "
            "VALUES (?, 'todo', 'created', ?)",
            (task_id, created_at),
        )
        conn.commit()
        return task_id


class CompletedTaskError(LookupError):
    pass


def move_board_task(task_id, status):
    changed_at = now_utc()
    with database_connection() as conn:
        existing = conn.execute(
            "SELECT id, status FROM tasks WHERE id = ?", (task_id,)
        ).fetchone()
        if existing is None:
            raise LookupError("That task no longer exists.")
        if existing["status"] == "done":
            raise CompletedTaskError("Completed tasks are read-only.")
        if existing["status"] == status:
            return
        cursor = conn.execute(
            "UPDATE tasks SET status = ?, updated_at = ?, completed_at = ? "
            "WHERE id = ?",
            (
                status,
                changed_at,
                changed_at if status == "done" else None,
                task_id,
            ),
        )
        conn.execute(
            "INSERT INTO task_history (task_id, status, action, created_at) "
            "VALUES (?, ?, 'moved', ?)",
            (task_id, status, changed_at),
        )
        conn.commit()
    if cursor.rowcount != 1:
        raise LookupError("That task no longer exists.")


def delete_board_task(task_id):
    changed_at = now_utc()
    with database_connection() as conn:
        existing = conn.execute(
            "SELECT status FROM tasks WHERE id = ?", (task_id,)
        ).fetchone()
        if existing is None:
            raise LookupError("That task no longer exists.")
        if existing["status"] == "done":
            raise CompletedTaskError("Completed tasks are read-only.")
        conn.execute(
            "INSERT INTO task_history (task_id, status, action, created_at) "
            "VALUES (?, ?, 'deleted', ?)",
            (task_id, existing["status"], changed_at),
        )
        cursor = conn.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
        conn.commit()
    if cursor.rowcount != 1:
        raise LookupError("That task no longer exists.")


def update_board_task(task_id, title, person, due_at=None):
    updated_at = now_utc()
    with database_connection() as conn:
        existing = conn.execute(
            "SELECT status FROM tasks WHERE id = ?", (task_id,)
        ).fetchone()
        if existing is None:
            raise LookupError("That task no longer exists.")
        if existing["status"] == "done":
            raise CompletedTaskError("Completed tasks are read-only.")
        cursor = conn.execute(
            "UPDATE tasks SET title = ?, person = ?, due_at = ?, updated_at = ? "
            "WHERE id = ?",
            (title, person, due_at, updated_at, task_id),
        )
        conn.commit()
    if cursor.rowcount != 1:
        raise LookupError("That task no longer exists.")


@app.get("/api/tasks")
async def list_tasks(request: Request):
    require_permission(request, "view")
    return {"tasks": database.all_tasks()}


def task_status_trends(today=None):
    today = today or datetime.now(timezone.utc).date()
    first_day = today - timedelta(days=6)
    window_start = f"{first_day.isoformat()}T00:00:00.000Z"
    window_end = f"{(today + timedelta(days=1)).isoformat()}T00:00:00.000Z"

    with database_connection() as conn:
        baseline = conn.execute(
            "SELECT history.task_id, history.status, history.action "
            "FROM task_history AS history "
            "JOIN ("
            "SELECT task_id, MAX(id) AS latest_id FROM task_history "
            "WHERE created_at < ? GROUP BY task_id"
            ") AS latest ON latest.latest_id = history.id",
            (window_start,),
        ).fetchall()
        changes = conn.execute(
            "SELECT task_id, status, action, created_at FROM task_history "
            "WHERE created_at >= ? AND created_at < ? ORDER BY id",
            (window_start, window_end),
        ).fetchall()

    current = {
        row["task_id"]: row["status"]
        for row in baseline
        if row["action"] != "deleted"
    }
    changes_by_day = {}
    for row in changes:
        changed_date = date.fromisoformat(row["created_at"][:10])
        changes_by_day.setdefault(changed_date, []).append(row)

    days = []
    for offset in range(7):
        day = first_day + timedelta(days=offset)
        for change in changes_by_day.get(day, []):
            task_id = change["task_id"]
            if change["action"] == "deleted":
                current.pop(task_id, None)
            else:
                current[task_id] = change["status"]
        days.append(
            {
                "date": day.isoformat(),
                "todo": sum(status == "todo" for status in current.values()),
                "doing": sum(status == "doing" for status in current.values()),
                "done": sum(status == "done" for status in current.values()),
            }
        )
    return days


@app.get("/api/tasks/trends")
async def task_trends(request: Request):
    require_permission(request, "view")
    return {"days": task_status_trends()}


@app.post("/api/tasks", status_code=201)
async def create_task(data: TaskCreate, request: Request):
    require_permission(request, "add")
    task_id = add_board_task(
        data.title,
        data.person,
        data.due_at.isoformat(timespec="seconds").replace("+00:00", "Z")
        if data.due_at
        else None,
    )
    task = database.get_task(task_id)
    if task is None:
        raise HTTPException(status_code=500, detail="The task could not be created.")
    return {"task": task}


@app.patch("/api/tasks/{task_id}/move")
async def move_task(task_id: int, data: TaskMove, request: Request):
    require_permission(request, "move")
    try:
        move_board_task(task_id, data.status)
    except CompletedTaskError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    task = database.get_task(task_id)
    return {"task": task}


@app.patch("/api/tasks/{task_id}")
async def edit_task(task_id: int, data: TaskUpdate, request: Request):
    require_permission(request, "edit")
    try:
        update_board_task(
            task_id,
            data.title,
            data.person,
            data.due_at.isoformat(timespec="seconds").replace("+00:00", "Z")
            if data.due_at
            else None,
        )
    except CompletedTaskError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {"task": database.get_task(task_id)}


@app.delete("/api/tasks/{task_id}", status_code=204)
async def remove_task(task_id: int, request: Request):
    require_permission(request, "delete")
    try:
        delete_board_task(task_id)
    except CompletedTaskError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return Response(status_code=204)


async def send_socket_error(websocket, message, request_id=None):
    await websocket.send_json(
        {"type": "error", "message": message, "request_id": request_id}
    )


@app.websocket("/ws")
async def board(websocket: WebSocket):
    origin = websocket.headers.get("origin")
    host = websocket.headers.get("host", "")
    if origin and urlsplit(origin).netloc.lower() != host.lower():
        await websocket.close(code=4403)
        return
    user_id = session_user_id(websocket.cookies.get(SESSION_COOKIE))
    user = get_user_by_id(user_id) if user_id else None
    if user is None or not has_permission(user, "view"):
        await websocket.close(code=4401 if user is None else 4403)
        return

    await websocket.accept()
    clients[websocket] = user["id"]
    await send_board()
    try:
        while True:
            try:
                message = await websocket.receive_json()
            except ValueError:
                await send_socket_error(websocket, "Send a valid task action.")
                continue
            if not isinstance(message, dict):
                await send_socket_error(websocket, "Send a valid task action.")
                continue

            request_id = message.get("request_id")
            if not isinstance(request_id, str) or len(request_id) > 100:
                request_id = None
            action = message.get("action")
            if not isinstance(action, str):
                await send_socket_error(
                    websocket, "That task action is not supported.", request_id
                )
                continue
            if action not in {"add", "edit", "move", "delete"}:
                await send_socket_error(
                    websocket, "That task action is not supported.", request_id
                )
                continue
            permission = "add" if action == "add" else action
            user = get_user_by_id(user_id)
            if user is None:
                await websocket.close(code=4401)
                return
            if not has_permission(user, permission):
                await send_socket_error(
                    websocket,
                    "You do not have permission to perform that action.",
                    request_id,
                )
                continue

            try:
                if action == "add":
                    task_data = TaskCreate.model_validate(message)
                    due_at = (
                        task_data.due_at.isoformat(timespec="seconds").replace(
                            "+00:00", "Z"
                        )
                        if task_data.due_at
                        else None
                    )
                    add_board_task(task_data.title, task_data.person, due_at)
                elif action == "edit":
                    task_id = message.get("id")
                    if not isinstance(task_id, int) or isinstance(task_id, bool):
                        raise ValueError("Choose a valid task.")
                    task_data = TaskUpdate.model_validate(message)
                    due_at = (
                        task_data.due_at.isoformat(timespec="seconds").replace(
                            "+00:00", "Z"
                        )
                        if task_data.due_at
                        else None
                    )
                    update_board_task(
                        task_id, task_data.title, task_data.person, due_at
                    )
                elif action == "move":
                    task_id = message.get("id")
                    status = message.get("status")
                    if not isinstance(task_id, int) or isinstance(task_id, bool):
                        raise ValueError("Choose a valid task.")
                    if not isinstance(status, str) or status not in {
                        "todo",
                        "doing",
                        "done",
                    }:
                        raise ValueError("Choose a valid task status.")
                    move_board_task(task_id, status)
                else:
                    task_id = message.get("id")
                    if not isinstance(task_id, int) or isinstance(task_id, bool):
                        raise ValueError("Choose a valid task.")
                    delete_board_task(task_id)
            except (ValueError, ValidationError) as exc:
                await send_socket_error(websocket, str(exc), request_id)
                continue
            except LookupError as exc:
                await send_socket_error(websocket, str(exc), request_id)
                continue
            except sqlite3.Error:
                logger.exception("Task board database action failed.")
                await send_socket_error(
                    websocket,
                    "The task could not be saved. Please try again.",
                    request_id,
                )
                continue
            if request_id:
                await websocket.send_json({"type": "ack", "request_id": request_id})
            await send_board()
    except WebSocketDisconnect:
        clients.pop(websocket, None)
    finally:
        clients.pop(websocket, None)


STATIC_DIR = os.path.join(PROJECT_DIR, "templates")


class TasklaneStaticFiles(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if response.headers.get("content-type", "").startswith("text/html"):
            response.headers["Cache-Control"] = "no-cache"
        accept = dict(scope.get("headers", [])).get(b"accept", b"").decode(
            "latin-1"
        )
        if response.status_code == 404 and "text/html" in accept:
            return error_page(
                404,
                "Page not found",
                "That page may have moved or no longer exists.",
            )
        return response


app.mount("/", TasklaneStaticFiles(directory=STATIC_DIR, html=True), name="static")


def is_taskman_instance(host, port):
    """Return whether the listener on this port is this application."""
    probe_host = "127.0.0.1" if host in {"0.0.0.0", "::"} else host
    try:
        with urlopen(f"http://{probe_host}:{port}/api/health", timeout=1) as response:
            return response.status == 200 and json.load(response) == {"service": "taskman"}
    except HTTPError as exc:
        exc.close()
        if exc.code != 404:
            return False
    except (OSError, URLError, ValueError, json.JSONDecodeError):
        return False

    try:
        with urlopen(f"http://{probe_host}:{port}/", timeout=1) as response:
            return response.status == 200 and b"tasklane" in response.read(8192).lower()
    except (OSError, URLError):
        return False


def run_server(host, port):
    """Start Taskman once, or reuse an already-running local Taskman instance."""
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        
        exclusive_address_use = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
        if exclusive_address_use is not None:
            listener.setsockopt(socket.SOL_SOCKET, exclusive_address_use, 1)
        else:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((host, port))
        listener.listen(socket.SOMAXCONN)
    except OSError as exc:
        listener.close()
        if exc.errno in {errno.EADDRINUSE, 10048}:
            if is_taskman_instance(host, port):
                print(f"Taskman is already running at http://{host}:{port}/. Reusing it.")
                return 0
            print(
                f"Cannot start Taskman: {host}:{port} is already in use by another application.",
                file=sys.stderr,
            )
            return 1
        raise

    try:
        import uvicorn

        config = uvicorn.Config(app, host=host, port=port)
        uvicorn.Server(config).run(sockets=[listener])
        return 0
    finally:
        listener.close()


def configured_port():
    value = os.getenv("PORT", "8765")
    try:
        port = int(value)
    except ValueError as exc:
        raise RuntimeError("PORT must be a number between 1 and 65535.") from exc
    if not 1 <= port <= 65535:
        raise RuntimeError("PORT must be a number between 1 and 65535.")
    return port


if __name__ == "__main__":
    try:
        raise SystemExit(run_server(os.getenv("TASKLANE_HOST", "127.0.0.1"), configured_port()))
    except RuntimeError as exc:
        print(f"Cannot start Taskman: {exc}", file=sys.stderr)
        raise SystemExit(2) from exc
