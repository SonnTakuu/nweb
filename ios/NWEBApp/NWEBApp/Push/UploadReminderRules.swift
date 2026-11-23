import Foundation

enum UploadReminderRules {
    static let settingsKey = "NWEBCandidateNotificationSettings"
    static func settings(_ defaults: UserDefaults) -> CandidateNotificationSettings {
        let initial = CandidateNotificationSettings()
        return initial.applying(defaults.dictionary(forKey: settingsKey) ?? [:]) ?? initial
    }

    static func isWake(_ info: [AnyHashable: Any]) -> Bool {
        guard info["kind"] as? String == "backup.reminder.check",
              let aps = info["aps"] as? [String: Any], aps.count == 1,
              let background = aps["content-available"] as? NSNumber,
              CFGetTypeID(background) != CFBooleanGetTypeID() else { return false }
        return background.doubleValue == 1
    }

    static func minute(_ date: Date, in calendar: Calendar) -> Int {
        calendar.component(.hour, from: date) * 60 + calendar.component(.minute, from: date)
    }

    static func inWindow(_ now: Date, _ settings: CandidateNotificationSettings, _ calendar: Calendar) -> Bool {
        settings.upload && (settings.startMinute..<settings.endMinute).contains(minute(now, in: calendar))
    }

    struct DayState: Codable {
        var woke: Date?
        var notified: Date?
        var uploaded: Date?

        func suppressed(_ now: Date, _ calendar: Calendar) -> Bool {
            [woke, notified, uploaded].compactMap { $0 }.contains { calendar.isDate($0, inSameDayAs: now) }
        }

        mutating func reserve(_ now: Date, calendar: Calendar, wifi: Bool, pending: Bool,
                              settings: CandidateNotificationSettings) -> Bool {
            guard wifi, pending, inWindow(now, settings, calendar),
                  let woke, calendar.isDate(woke, inSameDayAs: now),
                  ![notified, uploaded].compactMap({ $0 }).contains(where: { calendar.isDate($0, inSameDayAs: now) })
            else { return false }
            notified = now
            return true
        }
    }

    // Reserving an elapsed fallback also works if the user has cleared Notification Center.
    struct Fallback: Codable, Equatable {
        let first: Date
        let minute: Int

        func due(on now: Date, calendar: Calendar) -> Bool {
            now >= first && UploadReminderRules.minute(now, in: calendar) >= minute
        }
    }

    static func nextFallback(now: Date, settings: CandidateNotificationSettings,
                             state: DayState, calendar: Calendar) -> Fallback? {
        guard settings.upload else { return nil }
        let minute = (settings.startMinute + settings.endMinute) / 2
        let start = calendar.startOfDay(for: now)
        guard let today = calendar.date(bySettingHour: minute / 60, minute: minute % 60, second: 0, of: start) else { return nil }
        if today > now && !state.suppressed(now, calendar) {
            return Fallback(first: today, minute: minute)
        }
        guard let tomorrow = calendar.date(byAdding: .day, value: 1, to: start),
              let date = calendar.date(bySettingHour: minute / 60, minute: minute % 60, second: 0, of: tomorrow)
        else { return nil }
        return Fallback(first: date, minute: minute)
    }
}
