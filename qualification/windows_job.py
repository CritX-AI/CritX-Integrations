"""Contain a Windows host and its descendants from the first instruction."""

import ctypes as ct
import subprocess as sp
from contextlib import contextmanager
from collections.abc import Iterator

from cli import Diagnostic

CREATE_SUSPENDED = 0x4
EXTENDED_LIMIT_INFORMATION = 9
KILL_ON_JOB_CLOSE = 0x2000


class BasicLimits(ct.Structure):
    _fields_ = [
        ("ProcessTime", ct.c_int64), ("JobTime", ct.c_int64),
        ("LimitFlags", ct.c_uint32), ("MinimumWorkingSet", ct.c_size_t),
        ("MaximumWorkingSet", ct.c_size_t), ("ActiveProcessLimit", ct.c_uint32),
        ("Affinity", ct.c_size_t), ("PriorityClass", ct.c_uint32),
        ("SchedulingClass", ct.c_uint32),
    ]


class ExtendedLimits(ct.Structure):
    _fields_ = [
        ("BasicLimitInformation", BasicLimits), ("IoInfo", ct.c_uint64 * 6),
        ("ProcessMemoryLimit", ct.c_size_t), ("JobMemoryLimit", ct.c_size_t),
        ("PeakProcessMemoryUsed", ct.c_size_t), ("PeakJobMemoryUsed", ct.c_size_t),
    ]


@contextmanager
def job() -> Iterator[tuple]:
    kernel = ct.windll.kernel32
    # HANDLE and SIZE_T are pointer-sized on both Windows architectures.
    handle, dword = ct.c_void_p, ct.c_uint32
    kernel.CreateJobObjectW.argtypes = [handle, ct.c_wchar_p]
    kernel.CreateJobObjectW.restype = handle
    kernel.SetInformationJobObject.argtypes = [handle, dword, handle, dword]
    kernel.AssignProcessToJobObject.argtypes = [handle, handle]
    kernel.TerminateJobObject.argtypes = [handle, dword]
    kernel.CloseHandle.argtypes = [handle]
    # Popen closes the primary thread handle. Resume the process only after
    # assignment, so even a short-lived launcher cannot escape the job.
    resume = ct.windll.ntdll.NtResumeProcess
    resume.argtypes = [handle]
    resume.restype = ct.c_int32
    obj = kernel.CreateJobObjectW(None, None)
    if not obj:
        raise Diagnostic("Cannot create host job. Check Windows job support.")
    try:
        limits = ExtendedLimits()
        limits.BasicLimitInformation.LimitFlags = KILL_ON_JOB_CLOSE
        if not kernel.SetInformationJobObject(
            obj, EXTENDED_LIMIT_INFORMATION, ct.byref(limits), ct.sizeof(limits)
        ):
            raise Diagnostic("Cannot set host job limits. Check Windows job support.")
        yield kernel, obj, resume
    finally:
        kernel.CloseHandle(obj)


@contextmanager
def contained(child: sp.Popen, handles: tuple) -> Iterator[None]:
    kernel, obj, resume = handles
    process = int(child._handle)
    assigned = kernel.AssignProcessToJobObject(obj, process)
    try:
        if not assigned or resume(process) != 0:
            raise Diagnostic("Cannot start host in a Windows job. Check nested job permissions.")
        yield
    finally:
        if not assigned or not kernel.TerminateJobObject(obj, 1):
            if child.poll() is None:
                try:
                    sp.run(["taskkill", "/T", "/F", "/PID", str(child.pid)],
                           stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL, timeout=5)
                except (OSError, sp.TimeoutExpired):
                    pass
                if child.poll() is None:
                    child.kill()
