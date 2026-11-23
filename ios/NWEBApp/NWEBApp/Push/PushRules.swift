// Generic PushRules live in DigitaqShellKit. NWEB-only rules (candidate settings, health quota) stay here.
// Foundation only: scripts/*-test.sh compile this file together with the package's PushRules.swift (no module import then).
import Foundation
#if canImport(DigitaqShellKit)
import DigitaqShellKit
typealias PushRules = DigitaqShellKit.PushRules
#endif

extension PushRules {
    static func healthCandidateInfo(id: String) -> [String: String] {
        ["kind": "health.candidate", "url": "/posts/latest#candidate=" + id]
    }
}

/// 手机本机的三项偏好。一次提交先校验所有字段，再写入同一份设置。
struct CandidateNotificationSettings {
    var health = true
    var sora = true
    var upload = true
    var startMinute = 20 * 60
    var endMinute = 24 * 60

    var payload: [String: Any] {
        ["health": health, "sora": sora, "upload": upload, "startMinute": startMinute, "endMinute": endMinute]
    }

    func applying(_ changes: [String: Any]) -> Self? {
        guard !changes.isEmpty else { return nil }
        var next = self
        for (key, value) in changes {
            guard let number = value as? NSNumber else { return nil }
            switch key {
            case "health", "sora", "upload":
                guard CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
                switch key {
                case "health": next.health = number.boolValue
                case "sora": next.sora = number.boolValue
                default: next.upload = number.boolValue
                }
            case "startMinute", "endMinute":
                guard CFGetTypeID(number) != CFBooleanGetTypeID(),
                      let minutes = Int(exactly: number.doubleValue), (0...1440).contains(minutes) else { return nil }
                if key == "startMinute" { next.startMinute = minutes } else { next.endMinute = minutes }
            default:
                return nil
            }
        }
        return next.startMinute < next.endMinute ? next : nil
    }
}

/// 在交给系统前先占用当天的名额。多次后台唤醒和重新启动都共用这条记录。
struct HealthNotificationQuota {
    let defaults: UserDefaults
    private let key = "NWEBHealthLastNotificationDay"

    func reserve(at date: Date, calendar: Calendar) -> Bool {
        if let previous = defaults.object(forKey: key) as? Date, calendar.isDate(previous, inSameDayAs: date) {
            return false
        }
        defaults.set(date, forKey: key)
        return true
    }

    func release(_ reservation: Date) {
        if defaults.object(forKey: key) as? Date == reservation { defaults.removeObject(forKey: key) }
    }
}
