"""Read-only work tools shared by the two conversation profiles."""

import json
import time
from uuid import uuid4

from .contracts import ContractError


MODEL_PAGE_BYTES = 8192
BUFFERED_PAGE_LIMIT = 4
BUFFERED_PAGE_SECONDS = 60
LOCAL_CURSOR_PREFIX = "work-page:"
CURSOR_DESCRIPTION = (
    "Pass nextCursor with the same lookup arguments to continue. For a complete list, follow every nextCursor. "
    "If a page cannot be read, tell the user the list is partial."
)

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
            properties={
                field: {"type": "string", "description": CURSOR_DESCRIPTION} if field == "cursor" else {"type": "string"}
                for field in fields
            }, required=list(required),
        )
        for name, (description, fields, required) in TOOLS.items()
    ]


def register_discovery(llm, events, current_scope):
    for name in TOOLS:
        llm.register_function(name, _handler(name, events, current_scope))


def _handler(name, events, current_scope):
    buffered = {}
    buffered_scope = None

    async def run(request):
        nonlocal buffered_scope
        scope = current_scope() if events.ready and not events.ending else None
        if scope is not buffered_scope:
            buffered.clear()
            buffered_scope = scope
        result = {"ok": False, "error": {"code": "INSTANCE_UNAVAILABLE"}}
        if scope is not None:
            try:
                events.current()
                operation, params = _call(name, request.arguments)
                cursor = params.get("cursor", "")
                binding = (operation, {key: value for key, value in params.items() if key != "cursor"})
                if cursor.startswith(LOCAL_CURSOR_PREFIX):
                    pending = buffered.get(cursor)
                    if pending is None or pending[0] <= time.monotonic():
                        buffered.pop(cursor, None)
                        reply = {"ok": False, "error": {"code": "CURSOR_EXPIRED"}}
                    elif pending[1] != binding:
                        reply = {"ok": False, "error": {"code": "CURSOR_MISMATCH"}}
                    else:
                        buffered.pop(cursor)
                        reply = {"ok": True, "result": pending[2]}
                else:
                    reply = await events.read_work(operation, params)
                if events.ready and not events.ending and current_scope() is scope:
                    events.current()
                    local = events.session["voiceChatRef"]["instanceId"]
                    # Computer results may also contain peers. Keep every peer row within its host-authorized call.
                    allow_buffering = operation in {"findProjects", "findChats"} and params.get("instanceId", local) == local
                    result, remainder = _model_result(reply, allow_buffering)
                    if remainder is not None:
                        if len(buffered) >= BUFFERED_PAGE_LIMIT:
                            buffered.pop(next(iter(buffered)))
                        token = LOCAL_CURSOR_PREFIX + uuid4().hex
                        buffered[token] = (time.monotonic() + BUFFERED_PAGE_SECONDS, binding, remainder)
                        result["result"]["nextCursor"] = token
            except ContractError:
                if buffered_scope is scope:
                    buffered.clear()
            except TimeoutError:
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


def _model_result(reply, allow_buffering):
    if not reply["ok"]:
        return {"ok": False, "error": {"code": reply["error"]["code"]}}, None
    result = reply["result"]
    if "items" not in result:
        return {"ok": True, "result": result}, None
    items = [{key: value for key, value in item.items() if key != "summary"} for item in result["items"]]
    if not allow_buffering:
        return {"ok": True, "result": {**result, "items": items}}, None
    size = 0
    for index, item in enumerate(items):
        size += len(json.dumps(item, ensure_ascii=False).encode("utf-8"))
        # An exact reference may be large. A single row still fits the validated host reply bound.
        if index and size > MODEL_PAGE_BYTES:
            return {"ok": True, "result": {"items": items[:index]}}, {**result, "items": items[index:]}
    return {"ok": True, "result": {**result, "items": items}}, None
