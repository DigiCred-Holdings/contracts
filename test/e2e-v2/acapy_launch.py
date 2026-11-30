"""Runs `aca-py` with nest_asyncio stubbed out on Python 3.14.

The patch acapy_agent.vc.ld_proofs applies at import breaks asyncio.timeout on 3.14, so ACA-Py 1.6 dies at
wallet open. Only the JSON-LD document loader uses it, and this e2e is AnonCreds only.
"""

from __future__ import annotations

import sys
import types

if sys.version_info >= (3, 14):
    stub = types.ModuleType("nest_asyncio")
    setattr(stub, "apply", lambda *args, **kwargs: None)
    sys.modules["nest_asyncio"] = stub

from acapy_agent.__main__ import script_main  # noqa: E402

if __name__ == "__main__":
    sys.exit(script_main())
