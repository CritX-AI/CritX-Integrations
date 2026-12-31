---
name: check
description: Check a lifecycle record on demand with the installed runner, without dispatch.
argument-hint: RECORD
disable-model-invocation: true
---

Run `critx-runners check RECORD` with the supplied file path as a single argument. Report its result, including the runner's key and pointer on a binding failure. Exit 1 means the check does not hold; exit 2 means it could not be examined. Do not dispatch or edit the record.
