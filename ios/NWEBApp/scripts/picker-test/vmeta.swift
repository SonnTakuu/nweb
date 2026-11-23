import AVFoundation
let src = URL(fileURLWithPath: CommandLine.arguments[1]), dst = URL(fileURLWithPath: CommandLine.arguments[2])
try? FileManager.default.removeItem(at: dst)
let sem = DispatchSemaphore(value: 0)
Task {
  let ex = AVAssetExportSession(asset: AVURLAsset(url: src), presetName: AVAssetExportPresetPassthrough)!
  func item(_ id: AVMetadataIdentifier, _ v: String) -> AVMetadataItem { let m = AVMutableMetadataItem(); m.identifier = id; m.value = v as NSString; m.dataType = kCMMetadataBaseDataType_UTF8 as String; return m }
  ex.metadata = [item(.quickTimeMetadataLocationISO6709, "+35.0116+135.7681+010.000/"), item(.quickTimeMetadataCreationDate, "2026-08-20T18:30:00+0900")]
  do { try await ex.export(to: dst, as: .mov); print("ok") } catch { print("err", error) }
  sem.signal()
}
sem.wait()
