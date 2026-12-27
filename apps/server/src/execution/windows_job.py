"""Own an approved shell and all its children until the supervisor exits.

Start with an explicit CPython executable and -I -S. Only this process owns
the job handle. On failure to set up containment, do not launch the command.
This is a lifecycle guarantee, not an OS filesystem or network sandbox.
"""

import ctypes as ct
from ctypes import wintypes as wt
import subprocess
import sys


class BasicLimits(ct.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ct.c_int64),
        ("PerJobUserTimeLimit", ct.c_int64),
        ("LimitFlags", wt.DWORD),
        ("MinimumWorkingSetSize", ct.c_size_t),
        ("MaximumWorkingSetSize", ct.c_size_t),
        ("ActiveProcessLimit", wt.DWORD),
        ("Affinity", ct.c_size_t),
        ("PriorityClass", wt.DWORD),
        ("SchedulingClass", wt.DWORD),
    ]


class ExtendedLimits(ct.Structure):
    _fields_ = [
        ("BasicLimitInformation", BasicLimits),
        ("IoInfo", ct.c_uint64 * 6),
        ("ProcessMemoryLimit", ct.c_size_t),
        ("JobMemoryLimit", ct.c_size_t),
        ("PeakProcessMemoryUsed", ct.c_size_t),
        ("PeakJobMemoryUsed", ct.c_size_t),
    ]


def own_job():
    kernel = ct.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [ct.c_void_p, wt.LPCWSTR]
    kernel.CreateJobObjectW.restype = wt.HANDLE
    kernel.SetInformationJobObject.argtypes = [wt.HANDLE, ct.c_int, ct.c_void_p, wt.DWORD]
    kernel.SetInformationJobObject.restype = wt.BOOL
    kernel.AssignProcessToJobObject.argtypes = [wt.HANDLE, wt.HANDLE]
    kernel.AssignProcessToJobObject.restype = wt.BOOL
    kernel.GetCurrentProcess.argtypes = []
    kernel.GetCurrentProcess.restype = wt.HANDLE

    job = kernel.CreateJobObjectW(None, None)  # Anonymous and non-inheritable.
    if not job:
        raise ct.WinError(ct.get_last_error())
    limits = ExtendedLimits()
    limits.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    extended_limit_information = 9
    if not kernel.SetInformationJobObject(job, extended_limit_information, ct.byref(limits), ct.sizeof(limits)):
        raise ct.WinError(ct.get_last_error())
    # Joining before spawn eliminates the interval in which an unassigned
    # shell might launch children. Do not close the handle before process exit.
    if not kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess()):
        raise ct.WinError(ct.get_last_error())


if __name__ == "__main__":
    cwd, shell, command = sys.argv[1:]
    try:
        own_job()
        code = subprocess.call([shell, "-c", command], cwd=cwd, close_fds=True,
                               stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr)
    except OSError as error:
        print("Windows command supervisor failed:", error, file=sys.stderr)
        sys.exit(125)
    sys.exit(code)
