"""Shared provider function registration for the desktop-reviewed work proposal."""


def proposal_tool(function_schema):
    return function_schema(
        name="propose_current_work",
        description=(
            "When the user explicitly asks to hand off work, propose the exact task text "
            "for the currently selected work chat. The user must review and approve it "
            "on the desktop. This tool does not send or retry a work message."
        ),
        properties={"text": {"type": "string", "maxLength": 4096}},
        required=["text"],
    )


async def propose_work(params, events, current):
    arguments = params.arguments
    if not isinstance(arguments, dict) or set(arguments) != {"text"} or not isinstance(arguments["text"], str):
        await params.result_callback({"staged": False})
        return
    try:
        staged = current() and await events.propose_current_work(arguments["text"]) and current()
    except (TimeoutError, ValueError):
        staged = False
    await params.result_callback({
        "staged": staged,
        "meaning": "Awaiting desktop review. No work message was sent." if staged else "No proposal was confirmed.",
    })
