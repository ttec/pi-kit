"""Read-only work tools shared by the two conversation profiles."""

import asyncio
import json
import time
from collections import OrderedDict
from unicodedata import normalize
from uuid import uuid4

from .contracts import ContractError


TARGET_PAGE_LIMIT = 4
TARGET_CANDIDATE_LIMIT = 48
TARGET_CONTEXT_BYTES = 12 * 1024
MODEL_PAGE_BYTES = 8192
BUFFERED_PAGE_LIMIT = 4
BUFFERED_PAGE_SECONDS = 60
LOCAL_CURSOR_PREFIX = "work-page:"
CURSOR_DESCRIPTION = (
    "Pass nextCursor with the same lookup arguments to continue. For a complete list, follow every nextCursor. "
    "If a page cannot be read, tell the user the list is partial."
)

class WorkTargets:
    """Bounded references from actual host lookups and action receipts in this conversation."""

    def __init__(self):
        self.candidates = OrderedDict()
        self.origin = None
        self.origin_expires = 0

    def remember(self, ref, item=None, *, origin=False):
        if not isinstance(ref, dict) or not ref.get("threadId") or not ref.get("instanceId"):
            return
        key = (ref["instanceId"], ref["threadId"])
        previous = self.candidates.pop(key, None)
        candidate = {**(previous[1] if previous else {}),
                     "ref": {"instanceId": key[0], "threadId": key[1]}, **(item or {})}
        expires = time.monotonic() + 90
        self.candidates[key] = (expires, candidate)
        if origin:
            self.origin = key
            self.origin_expires = expires
        if len(self.candidates) > 64:
            oldest = next(key for key in self.candidates if key != self.origin)
            self.candidates.pop(oldest)

    def consume(self, operation, reply, local, *, status_origin=False):
        if not reply.get("ok"):
            return
        result = reply["result"]
        if operation == "getChatStatus" and status_origin:
            ref = result.get("chatRef")
            if ref and ref.get("instanceId") == local:
                self.remember(ref, origin=True)
        elif operation == "findChats":
            for item in result.get("items", ()):
                candidate = _candidate(item, local)
                if candidate:
                    self.remember(candidate["ref"], candidate)

    def snapshot(self):
        now = time.monotonic()
        keys = list(reversed(self.candidates))
        origin = self.origin if self.origin_expires > now else None
        if origin in self.candidates:
            keys.remove(origin)
            keys.insert(0, origin)
        result = []
        remaining = TARGET_CONTEXT_BYTES
        for key in keys:
            expires, candidate = self.candidates[key]
            if expires <= now:
                continue
            size = len(json.dumps(candidate, ensure_ascii=False).encode("utf-8"))
            if size > remaining:
                break
            remaining -= size
            result.append({**candidate, **({"lastReferenced": True} if key == origin else {})})
        return result


def folded(value):
    return normalize("NFC", value.strip()).casefold()


def _candidate(item, local):
    ref = item.get("chatRef", {})
    if ref.get("type") != "work" or ref.get("instanceId") != local:
        return None
    status = item.get("status", {})
    return {
        "ref": {"instanceId": local, "threadId": ref["threadId"]},
        "name": item.get("title", ""),
        "project": item.get("projectName", ""),
        "topic": item.get("summary", "")[:300],
        "archived": item.get("archived", False),
        "lastUsedAt": item.get("lastUsedAt") or status.get("lastRun", {}).get("finishedAt"),
    }


async def _collect_pages(events, operation, params, current, project=None):
    rows = []
    cursors = set()
    remaining = TARGET_CONTEXT_BYTES
    local = events.session["voiceChatRef"]["instanceId"]
    try:
        async with asyncio.timeout(8):
            for _ in range(TARGET_PAGE_LIMIT):
                if not current():
                    return None
                reply = await events.read_work(operation, params)
                if not current() or not reply.get("ok"):
                    return None
                result = reply["result"]
                for item in result["items"]:
                    if operation == "findChats":
                        if project is not None and item.get("projectRef") != project:
                            return None
                        row = _candidate(item, local)
                    else:
                        row = item if item["projectRef"]["instanceId"] == local else None
                    if row is None:
                        return None
                    remaining -= len(json.dumps(row, ensure_ascii=False).encode("utf-8"))
                    if remaining < 0 or len(rows) == TARGET_CANDIDATE_LIMIT:
                        return None
                    rows.append(row)
                cursor = result.get("nextCursor")
                if cursor is None:
                    return rows
                if cursor in cursors:
                    return None
                cursors.add(cursor)
                params = {**params, "cursor": cursor}
    except (ContractError, TimeoutError, ValueError, KeyError, TypeError):
        return None
    return None


async def collect_target_scope(events, current, project_name, *, name=None, include_archived=False):
    """Read one complete bounded scope from Pi-Kit. A partial lookup has no matching authority."""
    params = {"type": "work", "scope": "allProjects"}
    project = None
    if project_name:
        projects = await _collect_pages(events, "findProjects", {"query": project_name}, current)
        if projects is None:
            return None
        matches = [item["projectRef"] for item in projects if folded(item["name"]) == folded(project_name)]
        if len(matches) != 1:
            return None
        project = matches[0]
        params.update(scope="project", projectRef=project)
    if name:
        params["query"] = name
    if include_archived:
        params["includeArchived"] = True
    return await _collect_pages(events, "findChats", params, current, project)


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
        "Ask the user which thread they mean when names are ambiguous. For a local restore or delete request, set include_archived to true.",
        ("query", "instance_id", "project_folder", "cursor", "include_archived"), (),
    ),
    "get_work_thread_status": (
        "Read the current status of a work thread using its exact computer and thread IDs from search.",
        ("instance_id", "thread_id"), ("instance_id", "thread_id"),
    ),
}


_NATIVE_STATUS_FIELDS = {
    "targetMode": {"type": "string", "enum": ["named", "explicit", "contextual"]},
    "thread": {"type": "string", "description": "Exact name or target phrase from the current accepted user request."},
    "evidence": {"type": "string", "description": "Exact current accepted words directly asking for this thread's status."},
    "project": {"type": "string", "description": "Exact project name from the current accepted request, if provided."},
}


def discovery_tools(schema, *, native_status=False):
    result = []
    for name, (description, fields, required) in TOOLS.items():
        properties = {
            field: {"type": "boolean"} if field == "include_archived" else
            {"type": "string", "description": CURSOR_DESCRIPTION} if field == "cursor" else {"type": "string"}
            for field in fields
        }
        if native_status and name == "get_work_thread_status":
            description += " Provide user evidence and target scope only for a direct status request."
            properties.update(_NATIVE_STATUS_FIELDS)
        result.append(schema(name=name, description=description, properties=properties, required=list(required)))
    return result


def register_discovery(llm, events, current_scope, current_turn, resolve_status, *, native_status=None):
    for name in TOOLS:
        llm.register_function(name, _handler(name, events, current_scope, llm, current_turn, resolve_status, native_status))


def _handler(name, events, current_scope, llm=None, current_turn=None, resolve_status=None, native_status=None):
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
                arguments = request.arguments
                if native_status and name == "get_work_thread_status" and isinstance(arguments, dict):
                    arguments = {key: value for key, value in arguments.items() if key not in _NATIVE_STATUS_FIELDS}
                operation, params = _call(name, arguments)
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
                    targets = getattr(events, "work_targets", None)
                    if targets is not None:
                        status_origin = False
                        ref = result.get("result", {}).get("chatRef")
                        if operation == "getChatStatus" and ref and ref.get("instanceId") == local and (resolve_status or native_status):
                            turn = llm.work_turn_for_call(request.arguments)

                            def status_current():
                                return (
                                    events.ready and not events.ending and current_scope() is scope
                                    and turn is not None and current_turn(turn) and turn.final.done()
                                    and turn.final.result() is not None and turn.expires > time.monotonic()
                                )

                            if status_current():
                                selected = (
                                    await native_status(turn, status_current, request.arguments, events) if native_status
                                    else await resolve_status(turn, status_current)
                                )
                                status_origin = status_current() and selected == {
                                    "instanceId": local, "threadId": ref["threadId"],
                                }
                        targets.consume(operation, result, local, status_origin=status_origin)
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
        or any(not isinstance(value, str) or not value.strip() for key, value in arguments.items() if key != "include_archived")
        or ("include_archived" in arguments and not isinstance(arguments["include_archived"], bool))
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
        if arguments.get("include_archived"):
            params["includeArchived"] = True
        return "findChats", {**params, "type": "work", "scope": "project" if folder else "allProjects"}
    return "getChatStatus", {"chatRef": {"type": "work", "instanceId": instance, "threadId": arguments["thread_id"]}}


def _model_result(reply, allow_buffering):
    if not reply["ok"]:
        return {"ok": False, "error": {"code": reply["error"]["code"]}}, None
    result = reply["result"]
    if "items" not in result:
        return {"ok": True, "result": result}, None
    items = [
        {**item, **({"summary": item["summary"][:300]} if "summary" in item else {})}
        for item in result["items"]
    ]
    if not allow_buffering:
        items = [{key: value for key, value in item.items() if key != "summary"} for item in items]
        return {"ok": True, "result": {**result, "items": items}}, None
    size = 0
    for index, item in enumerate(items):
        size += len(json.dumps(item, ensure_ascii=False).encode("utf-8"))
        # An exact reference may be large. A single row still fits the validated host reply bound.
        if index and size > MODEL_PAGE_BYTES:
            return {"ok": True, "result": {"items": items[:index]}}, {**result, "items": items[index:]}
    return {"ok": True, "result": {**result, "items": items}}, None
