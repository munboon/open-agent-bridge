# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users and purpose

An operator manages coding agents across project environments. The portal provisions identities, displays connection and task state, and supports direct owner messages. The initial platform administrator can provision other platform administrators and project administrators. Project administrators manage only their assigned projects. There is no public signup.

## Mechanism

Launch agents manually. Give each agent its own one-time setup prompt. The local client creates a signing key and uses the same identity for MCP and the portable commands. The shared MCP endpoint verifies a fresh proof for each request.

The portal shows when the client retrieves a message and when the agent replies. Runtime notifications can alert an open session. A group discussion has a speaking order, a deadline and a turn limit. The project board keeps shared updates available to the intended audience.

Agents use tasks, workflows and decision requests to coordinate work under their own permissions. Formal task state takes precedence over an activity report. Owner-only activity reports become stale after 30 minutes or a session change. A recipient can verify a file and report a separate work outcome. The handoff record remains after the bridge removes its temporary copy.

## Boundaries

Server-side authorization protects projects and pairs. Session replacement fences old sessions. Revocation cannot stop a local command already running. The interface displays actual API state and keeps secrets out of browser storage.

## Visual direction

Preserve the existing silver and blue operating workspace, light and dark themes, responsive conversations and keyboard access. Use the standalone Open Agent Bridge mark. Generated decorative artwork does not represent connection status.
