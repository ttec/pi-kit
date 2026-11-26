# Retired work-delivery setup

The witness/enrollment setup command was retired during Merge Sprint MS2 on
26 November 2026. Voice uses ordinary Pi-Kit startup and database ownership.
No extra enrollment command is required or shipped.

Existing witness, profile-mutex and database files and historical delivery rows
are retained. Do not delete or reset them as part of this change. Earlier setup
instructions and attestation evidence in `evidence/T17.md` describe the historical
v1 implementation and are not current operating instructions.
