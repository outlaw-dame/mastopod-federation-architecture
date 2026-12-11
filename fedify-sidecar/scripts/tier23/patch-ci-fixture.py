"""CI-only source patch for the Tier 2+3 integration stack.

The stack runs every server on one runner, so relay.test / remote.test resolve
to 127.0.0.1. Fedify refuses private addresses by default (correctly, in
production). This patch enables Fedify's allowPrivateAddress in the isolated
CI checkout only; it is never committed to merged source. Same approach as
the OS4b live-federation workflow.
"""
from pathlib import Path

adapter = Path("src/federation/FedifyFederationAdapter.ts")
source = adapter.read_text()
needle = "const federation = createFederation<SidecarContext>({\n      kv,\n"
replacement = (
    "const federation = createFederation<SidecarContext>({\n      kv,\n"
    "      // Tier 2+3 isolated CI fixture only: peers resolve to loopback.\n"
    "      allowPrivateAddress: true,\n"
)
if source.count(needle) != 1:
    raise SystemExit("expected exactly one Fedify constructor site")
adapter.write_text(source.replace(needle, replacement, 1))
print("patched", adapter)
