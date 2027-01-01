# Mico session vocabulary

[简体中文](CONTEXT.zh-CN.md) · [Domain architecture](docs/architecture/README.md)

## Sessions and execution

**Session**
A resumable conversation containing turns and a selected history path.

**Turn**
A unit of work initiated by a user request. A retry belongs to the same turn.

**Run**
One attempt to execute a turn. A retry opens a new run, which may span multiple model steps.

**Model step**
One logical model request and response. A transport retry before the first chunk can reuse the prepared input for that step.

**Steering**
An instruction waiting for a later step of the current run. A queued message waits for a separate turn.

## Tools and history

**Tool call**
An operation and arguments proposed by the model. A denied call can have only an error result.

**Unknown outcome**
The state of a tool call with a recorded start and no confirmed result. Retry of the affected turn is blocked pending review.

**Context projection**
The history, instructions and observations selected for one model step. Different steps can select different content from the same history.
