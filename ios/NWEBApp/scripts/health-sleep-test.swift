import Foundation

@main struct HealthSleepTest {
    static func main() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Tokyo")!
        let formatter = ISO8601DateFormatter()
        func date(_ value: String) -> Date { formatter.date(from: value)! }
        let now = date("2026-11-17T13:00:00+09:00")
        func interval(_ a: String, _ b: String) -> HealthSleepInterval {
            HealthSleepInterval(start: date(a), end: date(b))
        }
        func check(_ name: String, _ value: @autoclosure () -> Bool) {
            guard value() else { print("FAIL \(name)"); exit(1) }
            print("ok \(name)")
        }
        let night = interval("2026-11-16T23:00:00+09:00", "2026-11-17T07:00:00+09:00")
        let overlap = interval("2026-11-17T01:00:00+09:00", "2026-11-17T06:00:00+09:00")
        let sleep = HealthSleep.aggregate([overlap, night, night], now: now, calendar: calendar)
        check("overlapping sources union", sleep.count == 1 && sleep[0].minutes == 480)
        check("wake day", calendar.component(.day, from: sleep[0].day) == 17)
        check("bedtime preserved", sleep[0].start == night.start)
        let split = [interval("2026-11-16T23:00:00+09:00", "2026-11-17T02:00:00+09:00"),
                     interval("2026-11-17T03:00:00+09:00", "2026-11-17T07:00:00+09:00")]
        let splitNight = HealthSleep.aggregate(split, now: now, calendar: calendar).first
        check("only longest continuous block counted", splitNight?.minutes == 240)
        check("longest block supplies bedtime", splitNight?.start == split[1].start)
        check("ongoing night skipped", HealthSleep.aggregate([night], now: date("2026-11-17T07:30:00+09:00"), calendar: calendar).isEmpty)
        check("future end skipped", HealthSleep.aggregate([night], now: date("2026-11-17T06:00:00+09:00"), calendar: calendar).isEmpty)
        check("empty data", HealthSleep.aggregate([], now: now, calendar: calendar).isEmpty)
        check("invalid interval", HealthSleep.aggregate([HealthSleepInterval(start: night.end, end: night.start)], now: now, calendar: calendar).isEmpty)
        let nap = interval("2026-11-16T14:00:00+09:00", "2026-11-16T15:00:00+09:00")
        check("short sleep not a night", HealthSleep.aggregate([nap], now: now, calendar: calendar).isEmpty)
        let napAndNight = HealthSleep.aggregate([nap, overlap, night], now: now, calendar: calendar).first
        check("afternoon nap does not move bedtime", napAndNight?.start == night.start)
        check("afternoon nap excluded from duration", napAndNight?.minutes == 480)
        let lateNap = interval("2026-11-17T10:45:00+09:00", "2026-11-17T11:45:00+09:00")
        let morningNapAndNight = HealthSleep.aggregate([night, lateNap], now: date("2026-11-17T12:00:00+09:00"), calendar: calendar).first
        check("recent short nap does not delay finished main sleep", morningNapAndNight?.minutes == 480)
        let adjacent = [interval("2026-11-16T23:00:00+09:00", "2026-11-17T02:00:00+09:00"),
                        interval("2026-11-17T02:00:00+09:00", "2026-11-17T07:00:00+09:00")]
        check("adjacent stages remain continuous", HealthSleep.aggregate(adjacent, now: now, calendar: calendar).first?.minutes == 480)
        let smallBlocks = [nap, interval("2026-11-16T23:00:00+09:00", "2026-11-17T01:00:00+09:00")]
        check("short blocks cannot combine into main sleep", HealthSleep.aggregate(smallBlocks, now: now, calendar: calendar).isEmpty)
        let earlierLong = interval("2026-11-16T22:00:00+09:00", "2026-11-17T03:00:00+09:00")
        let shorterLast = interval("2026-11-17T04:00:00+09:00", "2026-11-17T07:00:00+09:00")
        check("longest need not be last", HealthSleep.aggregate([earlierLong, shorterLast], now: now, calendar: calendar).first?.start == earlierLong.start)
        check("sample limit accepted", HealthSleep.aggregate(Array(repeating: night, count: 8192), now: now, calendar: calendar).first?.minutes == 480)
        check("overflow refuses partial night", HealthSleep.aggregate(Array(repeating: night, count: 8193), now: now, calendar: calendar).isEmpty)
        let old = interval("2026-09-16T23:00:00+09:00", "2026-09-17T07:00:00+09:00")
        check("old samples excluded", HealthSleep.aggregate([old], now: now, calendar: calendar).isEmpty)
        print("ALL OK")
    }
}
