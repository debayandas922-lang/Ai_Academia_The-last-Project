import os
import sqlite3
from contextlib import closing

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_FILE = os.path.join(BASE_DIR, "tasklane.db")


def connect():
    conn = sqlite3.connect(DB_FILE)
    conn.row_factory = sqlite3.Row
    return conn


def create_table():
    with closing(connect()) as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS tasks ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, "
            "title TEXT, person TEXT, status TEXT, "
            "created_at TEXT, updated_at TEXT, due_at TEXT, completed_at TEXT)"
        )
        columns = {
            row["name"] for row in conn.execute("PRAGMA table_info(tasks)").fetchall()
        }
        for column in ("created_at", "updated_at", "due_at", "completed_at"):
            if column not in columns:
                conn.execute(f"ALTER TABLE tasks ADD COLUMN {column} TEXT")
        conn.execute(
            "UPDATE tasks SET created_at = COALESCE(created_at, "
            "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), "
            "updated_at = COALESCE(updated_at, created_at, "
            "strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        )
        conn.commit()


def add_task(title, person):
    with closing(connect()) as conn:
        conn.execute(
            "INSERT INTO tasks (title, person, status) VALUES (?, ?, ?)",
            (title, person, "todo"),
        )
        conn.commit()


def all_tasks():
    with closing(connect()) as conn:
        rows = conn.execute(
            "SELECT id, title, person, status, created_at, updated_at, "
            "due_at, completed_at FROM tasks ORDER BY id"
        ).fetchall()
    return [dict(row) for row in rows]


def get_task(task_id):
    with closing(connect()) as conn:
        row = conn.execute(
            "SELECT id, title, person, status, created_at, updated_at, "
            "due_at, completed_at FROM tasks WHERE id = ?",
            (task_id,),
        ).fetchone()
    return dict(row) if row else None


def move_task(task_id, status):
    with closing(connect()) as conn:
        conn.execute(
            "UPDATE tasks SET status = ? WHERE id = ?",
            (status, task_id),
        )
        conn.commit()


def delete_task(task_id):
    with closing(connect()) as conn:
        conn.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
        conn.commit()
