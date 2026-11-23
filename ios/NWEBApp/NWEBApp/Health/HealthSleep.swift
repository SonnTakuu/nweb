import Foundation

struct HealthSleepInterval {
    var start: Date
    var end: Date
}

enum HealthSleep {
    struct Night {
        var day: Date
        var start: Date
        var minutes: Double
    }

    static func aggregate(_ samples: [HealthSleepInterval], now: Date, calendar: Calendar) -> [Night] {
        guard samples.count <= 8192 else { return [] }
        let intervals = samples.filter {
            $0.end <= now && $0.start < $0.end && $0.end.timeIntervalSince($0.start) <= 86400
        }.sorted { $0.start < $1.start }
        var nights: [Night] = []
        let today = calendar.startOfDay(for: now)
        for offset in 0..<30 {
            let day = calendar.date(byAdding: .day, value: -offset, to: today)!
            let end = calendar.date(bySettingHour: 12, minute: 0, second: 0, of: day)!
            let start = calendar.date(byAdding: .day, value: -1, to: end)!
            let pieces = intervals.compactMap { interval -> HealthSleepInterval? in
                let a = max(start, interval.start)
                let b = min(end, interval.end)
                return a < b ? HealthSleepInterval(start: a, end: b) : nil
            }
            guard let first = pieces.first else { continue }
            var merged = first
            var longest = first
            for piece in pieces.dropFirst() {
                if piece.start <= merged.end {
                    merged.end = max(merged.end, piece.end)
                } else {
                    if merged.end.timeIntervalSince(merged.start) > longest.end.timeIntervalSince(longest.start) {
                        longest = merged
                    }
                    merged = piece
                }
            }
            if merged.end.timeIntervalSince(merged.start) > longest.end.timeIntervalSince(longest.start) {
                longest = merged
            }
            // 只用最长连续睡眠块，午睡不提前入睡时间，也不累加到主睡眠。
            let duration = longest.end.timeIntervalSince(longest.start)
            guard longest.end <= now.addingTimeInterval(-3600), duration >= 180 * 60 else { continue }
            nights.append(Night(day: day, start: longest.start, minutes: duration / 60))
        }
        return nights
    }
}
