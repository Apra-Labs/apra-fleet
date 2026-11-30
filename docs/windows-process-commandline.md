# Reading a process command line on Windows without WMI

`isApraFleetProcess` (used by install, uninstall, stop and restart through the
graceful-stop path) must read another process's command line to decide whether a
pid is an apra-fleet process, and whether a sprint is still running. On Windows
this lives in `src/utils/process-utils.ts`.

## Why not WMI alone

WMI (`Win32_Process.CommandLine`) is unavailable or access-denied for a
non-admin, key-authenticated SSH session. A guard that depends on it cannot
verify anything in that session.

## Reader order

1. A native reader runs first. It compiles a small C# type with `Add-Type`,
   delivered via `-EncodedCommand`, and calls `NtQueryInformationProcess` with
   information class 60 (`ProcessCommandLineInformation`) on a handle opened with
   `PROCESS_QUERY_LIMITED_INFORMATION`. That access works for the same user's
   processes without elevation. The `UNICODE_STRING` buffer is read at an offset
   of `IntPtr.Size`, correct for both x86 and x64. The pid is integer-checked
   before it is placed in the script.
2. WMI runs only when the native reader returns null.
3. If both return null the process is treated as unverified and the guard fails
   closed. Callers must never read "no command line" as "not apra-fleet".

## Costs and limits

- Each Windows probe now compiles C# (about 0.5 s; the probe timeout is 15 s
  before WMI is tried).
- The readers are injectable (an argument with a default), so tests substitute
  them without changing the public signature.
- Not proven against a real key-auth non-admin SSH session; class 60 with a
  limited handle is documented to work for the same user's processes.
