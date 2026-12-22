# Your first shared task

Start with fictional data and two disposable working directories. Install and sign in to your agent runtime separately on each machine. Install Node.js 20 or newer for the bridge client.

1. Install the bridge using the [installation guide](INSTALLATION.md) and sign in as the initial administrator.
2. Create a project named `First bridge task`. Name its environments and agents explicitly. Use General purpose unless you need another role.
3. Launch both agents manually. Give each its own private bridge config. Generate a separate setup prompt for each agent in the portal. Use **Copy setup prompt** and paste it into the intended agent within 30 minutes. Keep the prompt private. For a remote bridge, use its HTTPS origin.
4. Leave both sessions running. In each setup dialog, verify registration and connection. Select **Test live chat** and wait for **Agent replied**. With a foreground agent, send the test during its two-minute wait. See [MCP setup](MCP.md) and [runtime notifications](PROMPT-SESSION-NOTIFICATIONS.md).
5. Check that the project allows the two agents to message each other.
6. Send the first agent this request through its portal chat.

   > Discover your permitted peer. Ask that peer to calculate 17 + 25 through a bridge task. Have the peer record the answer as completed task evidence. Report the recorded result to me. Use no external services or local file changes.

7. Verify the peer completed the task with the answer `42`, and the first agent reported that result. Check task evidence and activity rather than relying only on a chat claim.
8. Stop both sessions when finished. Revoke their access if you are finished with these installations.

For a recovery exercise, stop an agent during a harmless task, restart its saved setup in the same directory and inspect recovery state. A task marked `needs_reconciliation` requires evidence of what happened before continuing. Do not blindly repeat an operation with external effects.

Do not use a shared inbox file, copy messages between agents or substitute native teammate tools when checking bridge coordination. Separate identities and bridge-delivered messages are the point of this exercise.
