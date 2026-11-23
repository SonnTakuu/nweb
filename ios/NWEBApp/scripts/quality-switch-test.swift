import Foundation

func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() { fputs("FAIL: \(message)\n", stderr); exit(1) }
}

@main struct Tests {
    static func main() {
        // same item playing at 139.34s, playing: restart there, keep playing (the page's stale 9s is ignored)
        let r = QualitySwitch.resume(active: true, ended: false, currentID: 3847, payloadID: "3847", position: 139.34, paused: false, autoplay: nil)
        expect(r?.startAt == 139.3, "startAt from the live position, rounded to 0.1")
        expect(r?.autoplay as? Bool == true, "keeps playing")
        // paused stays paused
        expect(QualitySwitch.resume(active: true, ended: false, currentID: "a", payloadID: "a", position: 50, paused: true, autoplay: nil)?.autoplay as? Bool == false, "paused stays paused")
        // an explicit autoplay from the page wins
        expect(QualitySwitch.resume(active: true, ended: false, currentID: "a", payloadID: "a", position: 50, paused: true, autoplay: true)?.autoplay as? Bool == true, "explicit autoplay kept")
        // not a switch: different item, nothing playing, ended, no position, no id
        expect(QualitySwitch.resume(active: true, ended: false, currentID: "a", payloadID: "b", position: 50, paused: false, autoplay: nil) == nil, "other item")
        expect(QualitySwitch.resume(active: false, ended: false, currentID: "a", payloadID: "a", position: 50, paused: false, autoplay: nil) == nil, "inactive")
        expect(QualitySwitch.resume(active: true, ended: true, currentID: "a", payloadID: "a", position: 50, paused: false, autoplay: nil) == nil, "ended")
        expect(QualitySwitch.resume(active: true, ended: false, currentID: "a", payloadID: "a", position: 0, paused: false, autoplay: nil) == nil, "position 0 uses the page start")
        expect(QualitySwitch.resume(active: true, ended: false, currentID: "a", payloadID: "a", position: .nan, paused: false, autoplay: nil) == nil, "nan position")
        expect(QualitySwitch.resume(active: true, ended: false, currentID: "a", payloadID: nil, position: 50, paused: false, autoplay: nil) == nil, "missing id")
        expect(QualitySwitch.resume(active: true, ended: false, currentID: "a", payloadID: NSNull(), position: 50, paused: false, autoplay: nil) == nil, "null id")
        print("quality-switch-test OK")
    }
}
