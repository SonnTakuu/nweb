# Live Portrait fixtures

- `grace-hopper.jpg`: one frame extracted from the public-domain Grace Hopper sample used by the upstream test. The test builds a temporary Live Photo movie with FFmpeg and adds the 0.5-second Apple `still-image-time` track with the native packager, so no `.mov` fixture is distributed.
- The HDR test creates its Display P3/ISO gain-map input at runtime with the existing still-native synthetic path. It verifies the gain map before checking identifier, profile, and headroom preservation; no `.heic` fixture is distributed.


