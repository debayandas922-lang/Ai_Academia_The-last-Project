const statuses = ["todo", "doing", "done"];
let currentUser = null;
let authMode = "login";
let socket = null;
let reconnectTimer = null;
let boardLoadTimer = null;
let requestCounter = 0;
const pendingActions = new Map();

const elements = {
  preloader: document.getElementById("app-preloader"),
  clientErrorView: document.getElementById("client-error-view"),
  clientErrorMessage: document.getElementById("client-error-message"),
  clientErrorRetry: document.getElementById("client-error-retry"),
  appView: document.getElementById("app-view"),
  authView: document.getElementById("auth-view"),
  authForm: document.getElementById("auth-form"),
  authEmail: document.getElementById("auth-email"),
  authPassword: document.getElementById("auth-password"),
  authError: document.getElementById("auth-error"),
  authHeading: document.getElementById("auth-heading"),
  authDescription: document.getElementById("auth-description"),
  authSubmit: document.getElementById("auth-submit"),
  loginTab: document.getElementById("login-tab"),
  signupTab: document.getElementById("signup-tab"),
  userIdentity: document.getElementById("user-identity"),
  logoutButton: document.getElementById("logout-button"),
  currentDateTime: document.getElementById("current-datetime"),
  taskForm: document.getElementById("task-form"),
  taskTitle: document.getElementById("title"),
  taskPerson: document.getElementById("person"),
  taskSchedule: document.getElementById("schedule-at"),
  taskSubmit: document.querySelector("#task-form button[type='submit']"),
  status: document.getElementById("status"),
  connectionState: document.getElementById("connection-state"),
  boardError: document.getElementById("board-error"),
  boardLoading: document.getElementById("board-loading"),
  taskBoard: document.getElementById("task-board"),
  trendPanel: document.getElementById("trend-panel"),
  trendLoading: document.getElementById("trend-loading"),
  trendError: document.getElementById("trend-error"),
  trendEmpty: document.getElementById("trend-empty"),
  trendChart: document.getElementById("task-trend-chart"),
  trendGrid: document.getElementById("trend-grid"),
  trendLines: document.getElementById("trend-lines"),
  trendLabels: document.getElementById("trend-labels"),
  adminPanel: document.getElementById("admin-panel"),
  adminUsers: document.getElementById("admin-users"),
  adminError: document.getElementById("admin-error"),
  editDialog: document.getElementById("task-edit-dialog"),
  editForm: document.getElementById("task-edit-form"),
  editTitle: document.getElementById("edit-title"),
  editPerson: document.getElementById("edit-person"),
  editSchedule: document.getElementById("edit-schedule-at"),
  editError: document.getElementById("edit-error"),
  editSave: document.getElementById("task-edit-save"),
};

function setMessage(element, message) {
  element.textContent = message || "";
  element.hidden = !message;
}

async function requestJson(path, options = {}) {
  if (location.protocol === "file:") {
    throw new Error(
      "Open Tasklane at http://127.0.0.1:8765/ instead of opening the HTML file directly."
    );
  }
  let response;
  try {
    response = await fetch(path, {
      credentials: "same-origin",
      cache: "no-store",
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...options.headers,
      },
    });
  } catch {
    throw new Error(
      "Unable to reach Tasklane. Make sure the server is running, then retry."
    );
  }
  if (response.status === 204) {
    return null;
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    if (response.ok) {
      throw new Error("Tasklane returned an unreadable response. Please retry.");
    }
  }
  if (!response.ok) {
    const detail = Array.isArray(payload.details)
      ? payload.details.map((item) => item.message).join(" ")
      : "";
    const error = new Error(
      [payload.error || "The request could not be completed.", detail]
        .filter(Boolean)
        .join(" ")
    );
    error.status = response.status;
    throw error;
  }
  return payload;
}

function showClientErrorPage(error) {
  const message = error instanceof Error ? error.message : String(error || "");
  console.error("Tasklane encountered a client error.", error);
  disconnectSocket();
  elements.preloader.hidden = true;
  elements.appView.hidden = true;
  elements.authView.hidden = true;
  elements.clientErrorMessage.textContent =
    message || "Reload the page to try again.";
  elements.clientErrorView.hidden = false;
}

function showAuth(message = "", focusEmail = false) {
  disconnectSocket();
  currentUser = null;
  elements.preloader.hidden = true;
  elements.appView.hidden = true;
  elements.authView.hidden = false;
  if (focusEmail) {
    elements.authEmail.focus();
  }
  setMessage(elements.authError, message);
}

function showWorkspace(user) {
  currentUser = user;
  setupRoleWorkspace(user);
  elements.clientErrorView.hidden = true;
  elements.preloader.hidden = true;
  elements.authView.hidden = true;
  elements.appView.hidden = false;
  elements.taskForm.hidden = !can("add");
  elements.adminPanel.hidden = user.role !== "admin";
  elements.userIdentity.textContent = `${user.email} · ${user.role}`;
  elements.status.textContent = "Connecting";
  elements.connectionState.classList.remove("is-connected", "is-offline");
  setMessage(elements.boardError, "");
  elements.boardLoading.hidden = false;
  elements.taskBoard.hidden = true;
  setMessage(elements.trendError, "");
  elements.trendLoading.hidden = false;
  elements.trendEmpty.hidden = true;
  elements.trendChart.setAttribute("hidden", "");
  elements.trendPanel.setAttribute("aria-busy", "true");
  if (user.role === "admin") {
    loadUsers();
  }
  connectSocket();
}

function setupRoleWorkspace(user) {
  const isAdmin = user.role === "admin";
  elements.appView.classList.toggle("is-admin-workspace", isAdmin);
  elements.appView.classList.toggle("is-viewer-workspace", user.role === "viewer");
  elements.appView.querySelector("#workspace-sidebar")?.remove();
  if (!isAdmin) {
    return;
  }

  const sidebar = document.createElement("aside");
  sidebar.id = "workspace-sidebar";
  sidebar.className = "sidebar workspace-sidebar";
  const profile = document.createElement("div");
  profile.className = "profile workspace-profile";
  const avatar = document.createElement("div");
  avatar.className = "avatar large";
  avatar.textContent = user.email.slice(0, 2).toUpperCase();
  const identity = document.createElement("div");
  const email = document.createElement("strong");
  email.textContent = user.email;
  const role = document.createElement("span");
  role.textContent = "Administrator";
  identity.append(email, role);
  profile.append(avatar, identity);

  const nav = document.createElement("nav");
  nav.className = "workspace-nav";
  const label = document.createElement("p");
  label.className = "nav-label";
  label.textContent = "WORKSPACE";
  nav.append(label);
  for (const [href, icon, text] of [
    ["/", "▦", "Overview"],
    ["/my-tasks.html", "☷", "My tasks"],
    ["/calendar.html", "◷", "Calendar"],
  ]) {
    const link = document.createElement("a");
    link.className = "workspace-nav-link";
    link.href = href;
    const symbol = document.createElement("span");
    symbol.setAttribute("aria-hidden", "true");
    symbol.textContent = icon;
    link.append(symbol, document.createTextNode(text));
    if (href === "/") {
      link.classList.add("active");
      link.setAttribute("aria-current", "page");
    }
    nav.append(link);
  }
  sidebar.append(profile, nav);
  elements.appView.insertBefore(sidebar, elements.appView.firstChild);
}

function can(permission) {
  return Boolean(
    currentUser &&
      (currentUser.role === "admin" ||
        (Array.isArray(currentUser.permissions) &&
          currentUser.permissions.includes(permission)))
  );
}

function setAuthMode(mode) {
  authMode = mode;
  const isSignup = mode === "signup";
  elements.loginTab.classList.toggle("is-active", !isSignup);
  elements.signupTab.classList.toggle("is-active", isSignup);
  elements.loginTab.setAttribute("aria-pressed", String(!isSignup));
  elements.signupTab.setAttribute("aria-pressed", String(isSignup));
  elements.authHeading.textContent = isSignup ? "Create your account" : "Welcome back";
  elements.authDescription.textContent = isSignup
    ? "Use your email address to join the shared board."
    : "Sign in with your email to open your board.";
  elements.authSubmit.textContent = isSignup ? "Create account" : "Sign in";
  elements.authPassword.autocomplete = isSignup ? "new-password" : "current-password";
  elements.authPassword.minLength = isSignup ? 5 : 1;
  setMessage(elements.authError, "");
}

function updateCurrentDateTime() {
  elements.currentDateTime.dateTime = new Date().toISOString();
  elements.currentDateTime.textContent = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date());
}

function toLocalDateTimeInput(value) {
  if (!value) {
    return "";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

function toUtcIso(value) {
  return value ? new Date(value).toISOString() : null;
}

function formatLocalDateTime(value) {
  if (!value) {
    return "Not scheduled";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "Date unavailable";
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function setConnectionStatus(status, className) {
  elements.status.textContent = status;
  elements.connectionState.classList.remove("is-connected", "is-offline");
  if (className) {
    elements.connectionState.classList.add(className);
  }
}

function disconnectSocket() {
  clearTimeout(reconnectTimer);
  clearTimeout(boardLoadTimer);
  reconnectTimer = null;
  boardLoadTimer = null;
  pendingActions.clear();
  if (!socket) {
    return;
  }
  const activeSocket = socket;
  socket = null;
  activeSocket.onclose = null;
  activeSocket.close();
}

function connectSocket() {
  if (socket && socket.readyState < WebSocket.CLOSING) {
    return;
  }
  clearTimeout(reconnectTimer);
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${protocol}//${location.host}/ws`);
  const activeSocket = socket;

  activeSocket.onopen = function () {
    if (socket === activeSocket) {
      setConnectionStatus("Connected", "is-connected");
      clearTimeout(boardLoadTimer);
      boardLoadTimer = setTimeout(function () {
        if (socket === activeSocket && elements.taskBoard.hidden) {
          elements.boardLoading.hidden = true;
          setMessage(elements.boardError, "Your board is taking longer than expected to load. Reconnecting…");
          setConnectionStatus("Reconnecting", "is-offline");
          activeSocket.close();
        }
      }, 12000);
    }
  };

  activeSocket.onclose = function (event) {
    if (socket !== activeSocket) {
      return;
    }
    socket = null;
    clearTimeout(boardLoadTimer);
    boardLoadTimer = null;
    failPendingActions("The connection closed before the action was confirmed. Try again.");
    if (event.code === 4401) {
      showAuth("Your session expired. Sign in again.", true);
      return;
    }
    if (event.code === 4403) {
      setMessage(elements.boardError, "Your account no longer has board access.");
      return;
    }
    setConnectionStatus("Reconnecting", "is-offline");
    if (!elements.appView.hidden && currentUser) {
      reconnectTimer = setTimeout(connectSocket, 2000);
    }
  };

  activeSocket.onerror = function () {
    if (socket === activeSocket) {
      setConnectionStatus("Connection issue", "is-offline");
      if (elements.taskBoard.hidden) {
        elements.boardLoading.hidden = true;
        setMessage(elements.boardError, "We could not load your board. Tasklane will try to reconnect.");
      }
    }
  };

  activeSocket.onmessage = function (event) {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      setMessage(elements.boardError, "Tasklane sent an unreadable board update.");
      return;
    }
    if (Array.isArray(message)) {
      clearTimeout(boardLoadTimer);
      elements.boardLoading.hidden = true;
      elements.taskBoard.hidden = false;
      setMessage(elements.boardError, "");
      showBoard(message);
      return;
    }
    if (message && message.type === "board") {
      clearTimeout(boardLoadTimer);
      elements.boardLoading.hidden = true;
      elements.taskBoard.hidden = false;
      setMessage(elements.boardError, "");
      showBoard(message.tasks);
      if (message.trends_error) {
        showTrendError(message.trends_error);
      } else {
        setMessage(elements.trendError, "");
        renderTaskTrends(message.trends);
      }
      return;
    }
    if (message && message.type === "ack") {
      const pending = pendingActions.get(message.request_id);
      if (pending) {
        pendingActions.delete(message.request_id);
        clearTimeout(pending.timeout);
        if (pending.onSuccess) {
          pending.onSuccess();
        }
      }
      return;
    }
    if (message && message.type === "error") {
      const pending = pendingActions.get(message.request_id);
      if (pending) {
        pendingActions.delete(message.request_id);
        clearTimeout(pending.timeout);
        if (pending.onError) {
          pending.onError(message.message || "The task action failed.");
        }
      }
      setMessage(elements.boardError, message.message || "The task action failed.");
    }
  };
}

function failPendingActions(message) {
  for (const pending of pendingActions.values()) {
    clearTimeout(pending.timeout);
    if (pending.onError) {
      pending.onError(message);
    }
  }
  pendingActions.clear();
}

function sendAction(message, callbacks) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    setMessage(elements.boardError, "The board is reconnecting. Please try again.");
    return false;
  }
  const requestId = `task-${Date.now()}-${++requestCounter}`;
  if (callbacks) {
    const pending = { ...callbacks };
    pending.timeout = setTimeout(function () {
      if (!pendingActions.delete(requestId)) {
        return;
      }
      if (pending.onError) {
        pending.onError("Tasklane did not confirm the action. Please check the board and try again.");
      }
      setMessage(elements.boardError, "Tasklane did not confirm the action. Please check the board and try again.");
    }, 12000);
    pendingActions.set(requestId, pending);
  }
  try {
    socket.send(JSON.stringify({ ...message, request_id: requestId }));
  } catch {
    pendingActions.delete(requestId);
    if (callbacks && callbacks.onError) {
      callbacks.onError("The task could not be sent. Please try again.");
    }
    return false;
  }
  setMessage(elements.boardError, "");
  return true;
}

function makeButton(text, className, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = text;
  button.addEventListener("click", onClick);
  return button;
}

function showBoard(tasks) {
  if (!Array.isArray(tasks)) {
    showClientErrorPage(new Error("Tasklane received an invalid board update."));
    return;
  }
  const columnLabels = ["To do", "In progress", "Done"];
  document
    .querySelectorAll("#task-board .column-head h3")
    .forEach((heading, index) => {
      heading.textContent = columnLabels[index];
    });
  const grouped = { todo: [], doing: [], done: [] };
  for (const task of tasks) {
    if (grouped[task.status]) {
      grouped[task.status].push(task);
    }
  }
  for (const status of statuses) {
    const list = document.getElementById(status);
    const count = document.getElementById(`${status}-count`);
    list.replaceChildren();
    count.textContent = String(grouped[status].length);
    if (grouped[status].length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty-state";
      empty.textContent = "Nothing here yet.";
      list.append(empty);
    }
    for (const task of grouped[status]) {
      list.append(createTaskCard(task));
    }
  }
  document.getElementById("board-summary").textContent =
    `${tasks.length} ${tasks.length === 1 ? "task" : "tasks"} across your team.`;
}

function renderTaskTrends(days) {
  if (!Array.isArray(days) || days.length === 0) {
    elements.trendLoading.hidden = true;
    elements.trendChart.setAttribute("hidden", "");
    elements.trendEmpty.hidden = false;
    elements.trendPanel.setAttribute("aria-busy", "false");
    return;
  }

  const namespace = "http://www.w3.org/2000/svg";
  const makeSvgElement = (name, attributes, text) => {
    const node = document.createElementNS(namespace, name);
    for (const [key, value] of Object.entries(attributes || {})) {
      node.setAttribute(key, value);
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  };
  const plot = { left: 48, right: 698, top: 20, bottom: 178 };
  const values = days.flatMap((day) => [day.todo, day.doing, day.done]);
  const maximum = Math.max(4, Math.ceil(Math.max(0, ...values) / 4) * 4);
  const y = (value) => plot.bottom - (value / maximum) * (plot.bottom - plot.top);
  const x = (index) =>
    plot.left + (index * (plot.right - plot.left)) / Math.max(1, days.length - 1);

  elements.trendGrid.replaceChildren();
  elements.trendLines.replaceChildren();
  elements.trendLabels.replaceChildren();

  for (let step = 0; step <= 4; step += 1) {
    const value = (maximum * step) / 4;
    const yPosition = plot.bottom - (step * (plot.bottom - plot.top)) / 4;
    elements.trendGrid.append(
      makeSvgElement("line", {
        x1: plot.left,
        x2: plot.right,
        y1: yPosition,
        y2: yPosition,
        class: "trend-gridline",
      }),
      makeSvgElement(
        "text",
        { x: plot.left - 12, y: yPosition + 4, class: "trend-axis-label", "text-anchor": "end" },
        String(value)
      )
    );
  }

  const series = [
    { key: "todo", className: "todo", label: "Pending" },
    { key: "doing", className: "doing", label: "In progress" },
    { key: "done", className: "done", label: "Completed" },
  ];
  for (const item of series) {
    const points = days.map((day, index) => `${x(index)},${y(day[item.key])}`);
    elements.trendLines.append(
      makeSvgElement("polyline", {
        points: points.join(" "),
        class: `trend-line ${item.className}-line`,
      })
    );
    days.forEach((day, index) => {
      elements.trendLines.append(
        makeSvgElement("circle", {
          cx: x(index),
          cy: y(day[item.key]),
          r: 4,
          class: `trend-point ${item.className}-point`,
        })
      );
    });
  }

  const dateFormatter = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  days.forEach((day, index) => {
    const label = dateFormatter.format(new Date(`${day.date}T00:00:00Z`));
    elements.trendLabels.append(
      makeSvgElement(
        "text",
        { x: x(index), y: 210, class: "trend-axis-label", "text-anchor": "middle" },
        label
      )
    );
  });
  elements.trendLoading.hidden = true;
  elements.trendEmpty.hidden = true;
  elements.trendChart.removeAttribute("hidden");
  elements.trendPanel.setAttribute("aria-busy", "false");
}

function showTrendError(message) {
  elements.trendLoading.hidden = true;
  elements.trendChart.setAttribute("hidden", "");
  elements.trendEmpty.hidden = true;
  elements.trendPanel.setAttribute("aria-busy", "false");
  setMessage(elements.trendError, message || "Activity could not be loaded.");
}

function createTaskCard(task) {
  const card = document.createElement("article");
  card.className = `task-card${task.status === "done" ? " is-completed" : ""}`;
  card.dataset.taskId = String(task.id);
  const title = document.createElement("h3");
  title.className = "task-title";
  title.textContent = task.title;
  const person = document.createElement("p");
  person.className = "task-assignee";
  person.textContent = task.person;
  card.append(title, person);

  const created = document.createElement("p");
  created.className = "task-created";
  created.textContent = `Created ${formatLocalDateTime(task.created_at)}`;
  card.append(created);
  if (task.due_at) {
    const due = document.createElement("p");
    const dueDate = new Date(task.due_at);
    due.className = `task-due${dueDate < new Date() && task.status !== "done" ? " is-overdue" : ""}`;
    due.textContent = `Scheduled ${formatLocalDateTime(task.due_at)}`;
    card.append(due);
  }
  if (task.status === "doing" && task.updated_at) {
    const progress = document.createElement("p");
    progress.className = "task-created";
    progress.textContent = `In progress · last updated ${formatLocalDateTime(task.updated_at)}`;
    card.append(progress);
  }

  if (task.status === "done") {
    const completeLabel = document.createElement("span");
    completeLabel.className = "completed-label";
    completeLabel.textContent = `Completed ${formatLocalDateTime(task.completed_at)}`;
    card.append(completeLabel);
    return card;
  }

  const actionGroup = document.createElement("div");
  actionGroup.className = "card-actions";
  const position = statuses.indexOf(task.status);
  if (can("edit")) {
    actionGroup.append(
      makeButton("Edit", "quiet-button", function () {
        openEditDialog(task);
      })
    );
  }
  if (can("move")) {
    if (position === 0) {
      actionGroup.append(
        makeButton(currentUser.role === "admin" ? "Accept" : "Doing", "quiet-button", function () {
          sendAction({ action: "move", id: task.id, status: "doing" });
        })
      );
    }
    if (position === 0 || position === 1) {
      actionGroup.append(
        makeButton(currentUser.role === "admin" ? "Complete" : "Done", "quiet-button", function () {
          if (window.confirm("Mark this task completed? Completed tasks are read-only.")) {
            sendAction({ action: "move", id: task.id, status: "done" });
          }
        })
      );
    }
    if (position === 1) {
      actionGroup.append(
        makeButton(currentUser.role === "admin" ? "Pending" : "To do", "quiet-button", function () {
          sendAction({ action: "move", id: task.id, status: "todo" });
        })
      );
    }
  }
  if (can("delete")) {
    actionGroup.append(
      makeButton("Delete", "danger-button", function () {
        if (window.confirm(`Delete “${task.title}”? This cannot be undone.`)) {
          sendAction({ action: "delete", id: task.id });
        }
      })
    );
  }
  if (actionGroup.childElementCount > 0) {
    card.append(actionGroup);
  }
  return card;
}

function openEditDialog(task) {
  if (!can("edit") || task.status === "done") {
    return;
  }
  elements.editForm.dataset.taskId = String(task.id);
  elements.editTitle.value = task.title;
  elements.editPerson.value = task.person;
  elements.editSchedule.value = toLocalDateTimeInput(task.due_at);
  setMessage(elements.editError, "");
  elements.editDialog.showModal();
  elements.editTitle.focus();
}

async function loadUsers() {
  try {
    const result = await requestJson("/api/admin/users");
    renderUsers(result.users);
  } catch (error) {
    setMessage(elements.adminError, error.message);
  }
}

function renderUsers(users) {
  elements.adminUsers.replaceChildren();
  const count = document.getElementById("admin-user-count");
  if (count) {
    const memberCount = Array.isArray(users) ? users.length : 0;
    count.textContent = `${memberCount} ${memberCount === 1 ? "member" : "members"}`;
  }
  if (!Array.isArray(users) || users.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "No accounts have signed up yet.";
    elements.adminUsers.append(empty);
    return;
  }
  for (const user of users) {
    const row = document.createElement("form");
    row.className = "admin-user-row";
    row.addEventListener("submit", (event) => {
      event.preventDefault();
      saveUserAccess(row, user);
    });

    const identity = document.createElement("div");
    identity.className = "admin-user-identity";
    const email = document.createElement("strong");
    email.textContent = user.email;
    const roleText = document.createElement("span");
    const isCurrentUser = user.id === currentUser.id;
    roleText.textContent = `Current role: ${user.role}${isCurrentUser ? " (you)" : ""}`;
    identity.append(email, roleText);

    const roleLabel = document.createElement("label");
    roleLabel.className = "admin-field-label";
    roleLabel.textContent = "Role";
    const roleSelect = document.createElement("select");
    roleSelect.setAttribute("aria-label", `Role for ${user.email}`);
    for (const [label, value] of [
      ["Viewer", "viewer"],
      ["Manager", "manager"],
      ["Admin", "admin"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      roleSelect.append(option);
    }
    roleSelect.value = user.role;
    roleSelect.disabled = isCurrentUser;
    roleLabel.append(roleSelect);

    const permissionGroup = document.createElement("fieldset");
    permissionGroup.className = "permission-options";
    const legend = document.createElement("legend");
    legend.textContent = "Manager permissions";
    permissionGroup.append(legend);
    for (const [permission, labelText] of [
      ["view", "View board"],
      ["add", "Add tasks"],
      ["edit", "Edit tasks"],
      ["move", "Change status"],
      ["delete", "Delete tasks"],
    ]) {
      const label = document.createElement("label");
      label.className = "permission-option";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.name = "permissions";
      checkbox.value = permission;
      checkbox.checked = user.role === "manager" && user.permissions.includes(permission);
      label.append(checkbox, document.createTextNode(labelText));
      permissionGroup.append(label);
    }
    permissionGroup.hidden = user.role !== "manager";
    roleSelect.addEventListener("change", function () {
      permissionGroup.hidden = roleSelect.value !== "manager";
      if (roleSelect.value === "manager" && user.role !== "manager") {
        permissionGroup.querySelector('input[value="view"]').checked = true;
      }
    });

    const save = document.createElement("button");
    save.type = "submit";
    save.className = "quiet-button save-access";
    save.textContent = isCurrentUser ? "Your account" : "Save access";
    save.disabled = isCurrentUser;
    row.append(identity, roleLabel, permissionGroup, save);
    elements.adminUsers.append(row);
  }
}

async function saveUserAccess(form, user) {
  const role = form.querySelector("select").value;
  const permissions =
    role === "manager"
      ? Array.from(
          form.querySelectorAll('input[name="permissions"]:checked'),
          (input) => input.value
        )
      : [];
  if (role === "manager" && !permissions.includes("view")) {
    setMessage(elements.adminError, "Managers must be allowed to view the board.");
    return;
  }
  const save = form.querySelector('button[type="submit"]');
  save.disabled = true;
  try {
    await requestJson(`/api/admin/users/${user.id}/access`, {
      method: "PATCH",
      body: JSON.stringify({ role, permissions }),
    });
    setMessage(elements.adminError, "");
    await loadUsers();
  } catch (error) {
    setMessage(elements.adminError, error.message);
  } finally {
    save.disabled = false;
  }
}

elements.taskForm.addEventListener("submit", function (event) {
  event.preventDefault();
  const title = elements.taskTitle.value.trim();
  const person = elements.taskPerson.value.trim();
  if (!title || !person) {
    setMessage(elements.boardError, "Enter a task and an assignee.");
    return;
  }
  if (title.length > 200 || person.length > 120) {
    setMessage(elements.boardError, "Task titles are limited to 200 characters and assignees to 120.");
    return;
  }
  const dueAt = toUtcIso(elements.taskSchedule.value);
  if (elements.taskSchedule.value && !dueAt) {
    setMessage(elements.boardError, "Choose a valid schedule date and time.");
    return;
  }
  elements.taskSubmit.disabled = true;
  elements.taskSubmit.textContent = "Adding task…";
  const resetTaskSubmit = () => {
    elements.taskSubmit.disabled = false;
    elements.taskSubmit.textContent = "Create task";
  };
  const sent = sendAction(
    { action: "add", title, person, due_at: dueAt },
    {
      onSuccess: function () {
        resetTaskSubmit();
        if (
          elements.taskTitle.value.trim() === title &&
          elements.taskPerson.value.trim() === person
        ) {
          elements.taskTitle.value = "";
          elements.taskPerson.value = "";
          elements.taskSchedule.value = "";
          elements.taskTitle.focus();
        }
      },
      onError: function (message) {
        resetTaskSubmit();
        setMessage(elements.boardError, message);
      },
    }
  );
  if (!sent) {
    resetTaskSubmit();
  }
});

elements.loginTab.addEventListener("click", () => setAuthMode("login"));
elements.signupTab.addEventListener("click", () => setAuthMode("signup"));

elements.authForm.addEventListener("submit", async function (event) {
  event.preventDefault();
  setMessage(elements.authError, "");
  const email = elements.authEmail.value.trim();
  const password = elements.authPassword.value;
  if (!elements.authEmail.checkValidity()) {
    setMessage(elements.authError, "Enter a valid email address.");
    elements.authEmail.focus();
    return;
  }
  if (authMode === "signup" && password.length < 5) {
    setMessage(elements.authError, "Use a password with at least 5 characters.");
    elements.authPassword.focus();
    return;
  }
  if (!password || password.length > 128) {
    setMessage(elements.authError, "Enter a password of 1 to 128 characters.");
    elements.authPassword.focus();
    return;
  }
  elements.authSubmit.disabled = true;
  elements.loginTab.disabled = true;
  elements.signupTab.disabled = true;
  elements.authSubmit.textContent =
    authMode === "signup" ? "Creating account…" : "Signing in…";
  try {
    const result = await requestJson(`/api/auth/${authMode}`, {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    elements.authForm.reset();
    showWorkspace(result.user);
  } catch (error) {
    setMessage(elements.authError, error.message);
  } finally {
    elements.authSubmit.disabled = false;
    elements.loginTab.disabled = false;
    elements.signupTab.disabled = false;
    elements.authSubmit.textContent =
      authMode === "signup" ? "Create account" : "Sign in";
  }
});

elements.logoutButton.addEventListener("click", async function () {
  elements.logoutButton.disabled = true;
  try {
    await requestJson("/api/auth/logout", { method: "POST" });
    showAuth("");
    elements.authPassword.value = "";
    setAuthMode("login");
  } catch (error) {
    setMessage(elements.boardError, error.message);
  } finally {
    elements.logoutButton.disabled = false;
  }
});

elements.editForm.addEventListener("submit", function (event) {
  event.preventDefault();
  setMessage(elements.editError, "");
  const title = elements.editTitle.value.trim();
  const person = elements.editPerson.value.trim();
  if (!title || !person) {
    setMessage(elements.editError, "Enter a task and an assignee.");
    return;
  }
  const dueAt = toUtcIso(elements.editSchedule.value);
  if (elements.editSchedule.value && !dueAt) {
    setMessage(elements.editError, "Choose a valid schedule date and time.");
    return;
  }
  if (!window.confirm("Save these task changes?")) {
    return;
  }
  const taskId = Number(elements.editForm.dataset.taskId);
  elements.editSave.disabled = true;
  sendAction(
    { action: "edit", id: taskId, title, person, due_at: dueAt },
    {
      onSuccess: function () {
        elements.editSave.disabled = false;
        elements.editDialog.close();
      },
      onError: function (message) {
        elements.editSave.disabled = false;
        setMessage(elements.editError, message);
      },
    }
  );
});

document.getElementById("task-edit-cancel").addEventListener("click", function () {
  elements.editDialog.close();
});
document.getElementById("task-edit-close").addEventListener("click", function () {
  elements.editDialog.close();
});

elements.editDialog.addEventListener("click", function (event) {
  if (event.target === elements.editDialog) {
    elements.editDialog.close();
  }
});

elements.editDialog.addEventListener("close", function () {
  elements.editSave.disabled = false;
});

elements.clientErrorRetry.addEventListener("click", function () {
  location.reload();
});

window.addEventListener("error", function (event) {
  if (event.error) {
    showClientErrorPage(event.error);
  }
});

window.addEventListener("unhandledrejection", function (event) {
  showClientErrorPage(event.reason || new Error("Tasklane could not finish that action."));
});

setTimeout(function () {
  if (!elements.preloader.hidden) {
    showClientErrorPage(new Error("Tasklane is taking longer than expected to load. Reload to try again."));
  }
}, 18000);

elements.currentDateTime && updateCurrentDateTime();
setInterval(updateCurrentDateTime, 1000);
setAuthMode("login");
requestJson("/api/me")
  .then((result) => showWorkspace(result.user))
  .catch((error) => {
    if (error.status === 401) {
      showAuth("");
      elements.authEmail.focus();
      return;
    }
    showAuth(error.message);
  });
