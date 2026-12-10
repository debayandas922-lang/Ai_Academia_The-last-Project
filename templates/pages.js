(() => {
  const pageName = document.body.dataset.tasklanePage;
  const dashboard = document.querySelector(".standalone-view .dashboard-content");
  if (!pageName || !dashboard) {
    return;
  }

  const statusDetails = {
    todo: { heading: "Pending", label: "Pending", className: "status-todo" },
    doing: { heading: "Accepted", label: "Accepted", className: "status-doing" },
    done: { heading: "Completed", label: "Completed", className: "status-done" },
  };
  const statuses = ["todo", "doing", "done"];
  const board = document.querySelector(".css-task-board");
  const calendarShell = document.querySelector(".calendar-shell");
  const error = document.createElement("p");
  error.className = "form-error page-error";
  error.hidden = true;
  dashboard.prepend(error);

  let calendarMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  let tasks = [];

  async function requestJson(path, options = {}) {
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
      throw new Error("Unable to reach Tasklane. Make sure the server is running, then retry.");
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
      const requestError = new Error(
        payload.error || "The request could not be completed."
      );
      requestError.status = response.status;
      throw requestError;
    }
    return payload;
  }

  function setError(message) {
    error.textContent = message || "";
    error.hidden = !message;
  }

  function setUserIdentity(user) {
    const initials = user.email.slice(0, 2).toUpperCase();
    document.querySelectorAll(".standalone-view .avatar").forEach((avatar) => {
      avatar.textContent = initials;
    });
    const profileName = document.querySelector(".standalone-view .profile strong");
    const profileRole = document.querySelector(".standalone-view .profile span");
    if (profileName) {
      profileName.textContent = user.email;
    }
    if (profileRole) {
      profileRole.textContent = "Administrator";
    }
    const signOut = document.createElement("button");
    signOut.type = "button";
    signOut.className = "quiet-button page-signout";
    signOut.textContent = "Sign out";
    signOut.addEventListener("click", async () => {
      signOut.disabled = true;
      try {
        await requestJson("/api/auth/logout", { method: "POST" });
        location.assign("/");
      } catch (requestError) {
        setError(requestError.message);
        signOut.disabled = false;
      }
    });
    document.querySelector(".standalone-view .top-actions")?.append(signOut);
  }

  function setupTaskBoard() {
    if (!board) {
      return;
    }
    board.classList.remove("css-task-board");
    board.classList.add("live-task-board");
    board.replaceChildren();
    for (const status of statuses) {
      const column = document.createElement("section");
      column.className = "task-column";
      const header = document.createElement("div");
      header.className = "column-head";
      const title = document.createElement("h3");
      title.textContent = statusDetails[status].heading;
      const count = document.createElement("span");
      count.className = `badge ${status === "todo" ? "amber" : status === "doing" ? "blue" : "green"}`;
      count.id = `count-${status}`;
      count.textContent = "0";
      header.append(title, count);
      const list = document.createElement("div");
      list.className = "task-items";
      list.id = `tasks-${status}`;
      column.append(header, list);
      board.append(column);
    }
  }

  function makeAction(label, className, handler) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    button.addEventListener("click", handler);
    return button;
  }

  function renderTaskCard(task) {
    const card = document.createElement("article");
    card.className = `task-card live-task-card ${task.status === "done" ? "is-completed" : ""}`;
    card.dataset.taskId = String(task.id);

    const top = document.createElement("div");
    top.className = "card-top";
    const assignee = document.createElement("span");
    assignee.className = "project-tag";
    const dot = document.createElement("i");
    dot.className = "dot blue";
    assignee.append(dot, document.createTextNode(task.person));
    const status = document.createElement("span");
    status.className = `status-indicator ${task.status === "todo" ? "pending" : task.status === "doing" ? "accepted" : "completed"}`;
    status.textContent = statusDetails[task.status].label;
    top.append(assignee, status);

    const title = document.createElement("h4");
    title.textContent = task.title;
    card.append(top, title);
    const due = document.createElement("p");
    due.className = "task-desc live-task-due";
    due.textContent = task.due_at ? `Due: ${formatDate(task.due_at)}` : "No due date";
    card.append(due);

    if (task.status === "done") {
      return card;
    }
    const actions = document.createElement("div");
    actions.className = "card-actions";
    if (task.status === "todo") {
      actions.append(
        makeAction("Accept", "btn-act accept", () => moveTask(task.id, "doing")),
        makeAction("Complete", "btn-act complete", () => moveTask(task.id, "done"))
      );
    } else {
      actions.append(
        makeAction("Pending", "btn-act accept", () => moveTask(task.id, "todo")),
        makeAction("Complete", "btn-act complete", () => moveTask(task.id, "done"))
      );
    }
    actions.append(
      makeAction("Delete", "btn-act delete", () => deleteTask(task.id, task.title))
    );
    card.append(actions);
    return card;
  }

  function renderTasks() {
    const grouped = { todo: [], doing: [], done: [] };
    for (const task of tasks) {
      if (grouped[task.status]) {
        grouped[task.status].push(task);
      }
    }
    for (const status of statuses) {
      const list = document.getElementById(`tasks-${status}`);
      const count = document.getElementById(`count-${status}`);
      if (!list || !count) {
        continue;
      }
      count.textContent = String(grouped[status].length);
      list.replaceChildren();
      if (grouped[status].length === 0) {
        const empty = document.createElement("p");
        empty.className = "empty-state";
        empty.textContent = "Nothing here yet.";
        list.append(empty);
      } else {
        for (const task of grouped[status]) {
          list.append(renderTaskCard(task));
        }
      }
    }
  }

  async function loadTasks() {
    const result = await requestJson("/api/tasks");
    tasks = result.tasks;
    if (pageName === "my-tasks") {
      renderTasks();
    } else {
      renderCalendar();
    }
  }

  async function moveTask(taskId, status) {
    try {
      await requestJson(`/api/tasks/${taskId}/move`, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
      setError("");
      await loadTasks();
    } catch (requestError) {
      setError(requestError.message);
    }
  }

  async function deleteTask(taskId, title) {
    if (!window.confirm(`Delete “${title}”? This cannot be undone.`)) {
      return;
    }
    try {
      await requestJson(`/api/tasks/${taskId}`, { method: "DELETE" });
      setError("");
      await loadTasks();
    } catch (requestError) {
      setError(requestError.message);
    }
  }

  function formatDate(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "Date unavailable";
    }
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  }

  function dateKey(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  function setupCalendar() {
    if (!calendarShell) {
      return;
    }
    calendarShell.replaceChildren();
    const panel = document.createElement("section");
    panel.className = "panel calendar-panel";
    const toolbar = document.createElement("div");
    toolbar.className = "panel-heading calendar-toolbar";
    const heading = document.createElement("div");
    const eyebrow = document.createElement("p");
    eyebrow.className = "eyebrow";
    eyebrow.textContent = "WORKSPACE";
    const title = document.createElement("h2");
    title.id = "live-calendar-title";
    const description = document.createElement("p");
    description.className = "muted";
    description.textContent = "Tasks scheduled by due date";
    heading.append(eyebrow, title, description);

    const controls = document.createElement("div");
    controls.className = "calendar-controls";
    const previous = makeAction("‹", "icon-button", () => changeMonth(-1));
    previous.setAttribute("aria-label", "Previous month");
    const today = makeAction("Today", "secondary-button today-button", () => {
      calendarMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
      renderCalendar();
    });
    const next = makeAction("›", "icon-button", () => changeMonth(1));
    next.setAttribute("aria-label", "Next month");
    controls.append(previous, today, next);
    toolbar.append(heading, controls);

    const legend = document.createElement("div");
    legend.className = "cal-legend live-calendar-legend";
    for (const status of statuses) {
      const item = document.createElement("span");
      item.className = `calendar-status status-${status}`;
      item.textContent = statusDetails[status].heading;
      legend.append(item);
    }
    const grid = document.createElement("div");
    grid.id = "live-calendar-grid";
    grid.className = "calendar-grid live-calendar-grid";
    grid.setAttribute("aria-label", "Tasks scheduled by due date");
    panel.append(toolbar, legend, grid);
    calendarShell.append(panel);
  }

  function changeMonth(offset) {
    calendarMonth = new Date(
      calendarMonth.getFullYear(),
      calendarMonth.getMonth() + offset,
      1
    );
    renderCalendar();
  }

  function renderCalendar() {
    const grid = document.getElementById("live-calendar-grid");
    if (!grid) {
      return;
    }
    document.getElementById("live-calendar-title").textContent =
      new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(calendarMonth);
    grid.replaceChildren();
    for (const weekday of ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]) {
      const label = document.createElement("div");
      label.className = "cal-head";
      label.textContent = weekday;
      grid.append(label);
    }

    const firstDay = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth(), 1);
    const offset = (firstDay.getDay() + 6) % 7;
    const eventsByDate = new Map();
    for (const task of tasks) {
      if (!task.due_at) {
        continue;
      }
      const key = dateKey(new Date(task.due_at));
      eventsByDate.set(key, [...(eventsByDate.get(key) || []), task]);
    }
    const todayKey = dateKey(new Date());
    for (let index = 0; index < 42; index += 1) {
      const day = new Date(
        calendarMonth.getFullYear(),
        calendarMonth.getMonth(),
        index - offset + 1
      );
      const cell = document.createElement("div");
      cell.className = "cal-day";
      if (day.getMonth() !== calendarMonth.getMonth()) {
        cell.classList.add("muted-day");
      }
      if (dateKey(day) === todayKey) {
        cell.classList.add("is-today");
      }
      const number = document.createElement("span");
      number.className = "day-num";
      number.textContent = String(day.getDate());
      cell.append(number);
      for (const task of eventsByDate.get(dateKey(day)) || []) {
        const event = document.createElement("span");
        event.className = `cal-event status-${task.status}`;
        event.textContent = task.title;
        event.title = `${task.title} · ${task.person}`;
        cell.append(event);
      }
      grid.append(cell);
    }
  }

  async function initialize() {
    try {
      const result = await requestJson("/api/me");
      if (result.user.role !== "admin") {
        location.replace("/");
        return;
      }
      setUserIdentity(result.user);
      if (pageName === "my-tasks") {
        setupTaskBoard();
      } else {
        setupCalendar();
      }
      document.body.classList.add("page-ready");
      await loadTasks();
    } catch (requestError) {
      if (requestError.status === 401) {
        location.replace("/");
        return;
      }
      document.body.classList.add("page-ready");
      setError(requestError.message);
    }
  }

  initialize();
})();
