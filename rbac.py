"""Shared RBAC policy used by the Tasklane application."""

TASK_PERMISSIONS = frozenset({"view", "add", "edit", "move", "delete"})
ROLES = ("admin", "manager", "viewer")


def permissions_for(role: str, assigned=()):
    """Return the effective task permissions for a stored role."""
    if role == "admin":
        return sorted(TASK_PERMISSIONS)
    if role in {"user", "viewer"}:
        return ["view"]
    if role == "manager":
        return sorted(set(assigned) & TASK_PERMISSIONS)
    return []


def can(role: str, permission: str, assigned=()) -> bool:
    return permission in permissions_for(role, assigned)
