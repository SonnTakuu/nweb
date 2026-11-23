#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
PROJECT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
REPO_DIR=$(CDPATH= cd -- "$PROJECT_DIR/../.." && pwd)
WORK_DIR=${TMPDIR:?}/nweb-video-publish-editor-test-$$
BIN="$WORK_DIR/video-publish-editor-test"
MODULE_CACHE="$WORK_DIR/module-cache"
SOURCE=${1:-"$REPO_DIR/src/kit/sample.mp4"}

mkdir -p "$MODULE_CACHE"
trap 'rm -rf "$WORK_DIR"' EXIT

# The app files are checked against the local iOS SDK only. This is a
# typecheck, not a simulator/device build and it does not alter the project.
xcrun --sdk iphoneos swiftc -swift-version 5 -target arm64-apple-ios26.0 \
    -module-cache-path "$MODULE_CACHE" -typecheck \
    "$PROJECT_DIR/NWEBApp/VideoPublish/VideoPublishEditorCore.swift" \
    "$PROJECT_DIR/NWEBApp/VideoPublish/VideoPublishEditor.swift"

# The contract/core has no UIKit dependency, so the same logic can run as a
# native macOS command-line test against a real local sample movie.
xcrun --sdk macosx swiftc -swift-version 5 -module-cache-path "$MODULE_CACHE" \
    "$PROJECT_DIR/NWEBApp/VideoPublish/VideoPublishEditorCore.swift" \
    "$SCRIPT_DIR/video-publish-editor-test.swift" -o "$BIN"
"$BIN" "$SOURCE"
