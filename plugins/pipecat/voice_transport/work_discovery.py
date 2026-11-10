"""Read-only work tools shared by the two conversation profiles."""

import json

from .contracts import ContractError


TOOLS = {
    "list_computers": (
        "List known computers or find them by name. Use their exact instance IDs for follow-up work lookups.",
        ("query", "cursor"), (),
    ),
    "find_projects": (
        "Find known project folders by name on a computer. For work threads or chats, use find_work_threads. "
        "Omit the instance ID to search this voice chat's computer.",
        ("query", "instance_id", "cursor"), (),
    ),
    "find_work_threads": (
        "List work threads (work chats) on one computer. Omit the query to list threads or supply text to search. "
        "To scope to a project, provide its exact computer ID and "
        "project folder from the project results. Use the exact thread reference from the results for status. "
        "Ask the user which thread they mean when names are ambiguous.",
        ("query", "instance_id", "project_folder", "cursor"), (),
    ),
    "get_work_thread_status": (
        "Read the current status of a work thread using its exact computer and thread IDs from search.",
        ("instance_id", "thread_id"), ("instance_id", "thread_id"),
    ),
}


def discovery_tools(schema):
    return [
        schema(
            name=name, description=description,
            properties={field: {"type": "string"} for field in fields}, required=list(required),
        )
        for name, (description, fields, required) in TOOLS.items()
    ]


def register_discovery(llm, events, current_scope):
    for name in TOOLS:
        llm.register_function(name, _handler(name, events, current_scope))


def _handler(name, events, current_scope):
    async def run(request):
        scope = current_scope()
        result = {"ok": False, "error": {"code": "INSTANCE_UNAVAILABLE"}}
        if scope is not None:
            try:
                operation, params = _call(name, request.arguments)
                reply = await events.read_work(operation, params)
                if current_scope() is scope:
                    result = _model_result(reply)
            except (ContractError, TimeoutError):
                pass
            except ValueError:
                if current_scope() is scope:
                    result = {"ok": False, "error": {"code": "INVALID_ARGUMENT"}}
        await request.result_callback(result)

    return run


def _call(name, arguments):
    _, fields, required = TOOLS[name]
    if (
        not isinstance(arguments, dict)
        or arguments.keys() - set(fields)
        or set(required) - arguments.keys()
        or any(not isinstance(value, str) or not value.strip() for value in arguments.values())
    ):
        raise ValueError("Invalid work lookup arguments.")
    instance = arguments.get("instance_id")
    params = {key: arguments[key] for key in ("query", "cursor") if key in arguments}
    if instance is not None:
        params["instanceId"] = instance
    if name == "list_computers":
        return ("findInstances" if "query" in params else "listInstances"), params
    if name == "find_projects":
        return "findProjects", params
    if name == "find_work_threads":
        folder = arguments.get("project_folder")
        if folder is not None:
            if instance is None:
                raise ValueError("A project folder requires its computer ID.")
            params["projectRef"] = {"instanceId": instance, "cwd": folder}
        return "findChats", {**params, "type": "work", "scope": "project" if folder else "allProjects"}
    return "getChatStatus", {"chatRef": {"type": "work", "instanceId": instance, "threadId": arguments["thread_id"]}}


def _model_result(reply):
    if not reply["ok"]:
        return {"ok": False, "error": {"code": reply["error"]["code"]}}
    result = reply["result"]
    if "items" not in result:
        return {"ok": True, "result": result}
    items = [{key: value for key, value in item.items() if key != "summary"} for item in result["items"]]
    # Keep spoken lookups small and preserve exact references. Truncated pages require a narrower search.
    page = []
    remaining = 8192
    for item in items[:15]:
        remaining -= len(json.dumps(item, ensure_ascii=False).encode("utf-8"))
        if remaining < 0:
            break
        page.append(item)
    if len(page) < len(items):
        return {"ok": True, "result": {"items": page, "refineSearch": True}}
    return {"ok": True, "result": {**result, "items": page}}
