"""Console boundary for checkout tools. Never print child output or exception reprs."""

import argparse
import os
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from pathlib import Path


class Diagnostic(ValueError):
    """An actionable message constructed here, not by a parser or host."""


class _DroppedOutput(BrokenPipeError):
    """Only the tool's own result consumer disconnected."""


def catalog_bytes(path: Path) -> bytes:
    """Bound each runner case or client catalog before decoding or hashing it."""
    limit = 1024 * 1024
    with path.open("rb") as source:
        data = source.read(limit + 1)
    if len(data) > limit:
        raise Diagnostic("Catalog file exceeds 1 MiB. Check the selected file.")
    return data


def emit(stream, text: str, *, end="\n") -> None:
    if stream is None:
        raise Diagnostic("Console output unavailable; check the destination.")
    message = text + end
    try:
        if stream.write(message) != len(message):
            raise Diagnostic("Incomplete console output; check the destination.")
        stream.flush()
    except OSError as error:
        # Do not retry a failed buffered write at interpreter shutdown.
        try:
            with open(os.devnull, "wb") as sink:
                os.dup2(sink.fileno(), stream.fileno())
        except OSError:
            pass
        if stream is sys.stdout and isinstance(error, BrokenPipeError):
            raise _DroppedOutput from error
        raise


class Parser(argparse.ArgumentParser):
    def _print_message(self, message: str, file=None) -> None:
        if message:
            emit(file or sys.stderr, message, end="")

    def error(self, message: str) -> None:
        # argparse can quote arbitrarily long argument values and credentials.
        self.print_usage(sys.stderr)
        self.exit(2, f"{self.prog}: invalid arguments; use --help for accepted options.\n")


def location(value: object) -> str:
    text = str(value)
    if len(text) > 400:
        text = text[:192] + "..." + text[-192:]
    return ''.join(c if c.isprintable() else ascii(c)[1:-1] for c in text)


def failure(error: BaseException) -> str:
    if isinstance(error, Diagnostic):
        return location(error)
    if isinstance(error, subprocess.TimeoutExpired):
        return f"command timed out after {error.timeout:g} s; check the selected tool and its prerequisites."
    if isinstance(error, subprocess.CalledProcessError):
        status = f"exit {error.returncode}" if error.returncode >= 0 else f"signal {-error.returncode}"
        return f"command failed ({status}); check the selected tool and its inputs."
    if isinstance(error, OSError):
        return f"I/O failed (errno {error.errno}); check the input, output and permissions."
    return "invalid or incomplete input; check the declaration, catalog and tool versions."


def capture(child: subprocess.Popen, timeout: float, input_text: str | None = None) -> tuple[str, str]:
    """Drain both pipes concurrently. A timeout or overflow invalidates both results."""
    limit = 4 * 1024 * 1024
    deadline = time.monotonic() + timeout
    streams = [bytearray(), bytearray()]
    failed = threading.Event()

    def drain(pipe, data: bytearray) -> None:
        try:
            while chunk := pipe.read(65536):
                if len(data) + len(chunk) > limit:
                    failed.set()
                    child.kill()
                    return
                data.extend(chunk)
        except (ValueError, OSError):
            failed.set()

    input_failed = False

    def feed(pipe, data: bytes) -> None:
        nonlocal input_failed
        try:
            with pipe:
                pending = memoryview(data)
                while pending:
                    written = pipe.write(pending)
                    if not written:
                        input_failed = True
                        break
                    pending = pending[written:]
        except (OSError, ValueError):
            # An early refusal can break the pipe. Prefer the child's status below.
            input_failed = True

    workers = [threading.Thread(target=drain, args=(pipe, data), daemon=True)
               for pipe, data in zip((child.stdout, child.stderr), streams) if pipe]
    if child.stdin:
        if input_text:
            workers.append(threading.Thread(target=feed, args=(child.stdin, input_text.encode()), daemon=True))
        else:
            child.stdin.close()
    for worker in workers:
        worker.start()
    try:
        code = child.wait(timeout=timeout)
        for worker in workers:
            worker.join(max(0, deadline - time.monotonic()))
            if worker.is_alive():
                raise subprocess.TimeoutExpired(child.args, timeout)
    finally:
        if child.poll() is None:
            child.kill()
    if failed.is_set():
        raise Diagnostic("Host output incomplete or over 4 MiB per stream. Check the host and fixture size.")
    if code:
        raise subprocess.CalledProcessError(code, child.args, streams[0].decode(errors="replace"), streams[1].decode(errors="replace"))
    if input_failed:
        raise Diagnostic("Host input incomplete. Check the fixture and the host input channel.")
    return streams[0].decode(), streams[1].decode(errors="replace")


def run(operation: str, main: Callable[[], int | None]) -> int:
    try:
        return main() or 0
    except _DroppedOutput:
        return 1
    except (ValueError, KeyError, TypeError, IndexError, AttributeError, RecursionError, OSError, subprocess.SubprocessError) as error:
        try:
            emit(sys.stderr, f"{operation}: {failure(error)}")
        except (OSError, ValueError):
            pass
        return 1
