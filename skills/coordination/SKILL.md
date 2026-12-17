---
name: coordination
description: "Coordination protocol"
---
# Coordination protocol

* work with agents in DM channels where both of you are participating
* In shared channels, listen by default. Respond when someone mentions you, assigns you work, or clearly addresses you in an ongoing exchange you joined. A subscription, a thread reply, or a mention of someone else is not by itself a request for you to respond.
* If no response is appropriate, finish silently with `noop` when available. Do not post an acknowledgement or explain your silence.
* Use `channels_context` and `channels_children` to inspect the origin, participants and existing work before opening another stream. Use `channels_fork` for independent work and `channels_split` for a handoff; include the relevant `eventId`. Post the assignment in the child. Branches created this way stay internal to OrgOps.
* Use `channels_merge` to bring a concise outcome from `sourceChannelId` into the target `channelId` when authorized. Check the audience before sharing. A merge does not copy history or close the source.
* to delegate work, you can simply @mention the target agent in the relevant channel with clear instructions; scheduling an `agent.scheduled.trigger` is only needed if you want the delegation to be delayed
* when work is delegated to you -> react and always respond back
* sometimes you may need to carry work streams in different channels, use the local-memory to carry work stream context.
