import Foundation

@main
struct UploadReminderTest {
    static func main() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Tokyo")!
        func at(_ day: Int, _ hour: Int, _ minute: Int = 0) -> Date {
            calendar.date(from: DateComponents(year: 2026, month: 11, day: day, hour: hour, minute: minute))!
        }
        let settings = CandidateNotificationSettings()
        let evening = at(19, 20)
        let fallbackTime = at(19, 22)
        var state = UploadReminderRules.DayState()
        let schedule = UploadReminderRules.nextFallback(now: evening, settings: settings, state: state, calendar: calendar)!
        precondition(schedule.first == fallbackTime && !schedule.due(on: evening, calendar: calendar))
        precondition(schedule.due(on: fallbackTime, calendar: calendar))
        precondition(schedule.due(on: at(21, 22, 5), calendar: calendar)) // two unattended nights

        state.woke = evening
        precondition(UploadReminderRules.nextFallback(now: evening, settings: settings, state: state, calendar: calendar)?.first == at(20, 22))
        precondition(!state.reserve(evening, calendar: calendar, wifi: false, pending: true, settings: settings))
        precondition(!state.reserve(evening, calendar: calendar, wifi: true, pending: false, settings: settings))
        precondition(state.reserve(at(19, 21), calendar: calendar, wifi: true, pending: true, settings: settings))
        state = try JSONDecoder().decode(type(of: state), from: JSONEncoder().encode(state))
        precondition(!state.reserve(at(19, 23), calendar: calendar, wifi: true, pending: true, settings: settings))
        state.woke = at(20, 20)
        precondition(state.reserve(at(20, 20), calendar: calendar, wifi: true, pending: true, settings: settings))

        var late = UploadReminderRules.DayState()
        let firstWake = at(19, 22, 1)
        if schedule.due(on: firstWake, calendar: calendar) { late.notified = firstWake }
        late.woke = firstWake
        precondition(!late.reserve(firstWake, calendar: calendar, wifi: true, pending: true, settings: settings))
        late = .init(woke: evening, uploaded: at(19, 7))
        precondition(!late.reserve(evening, calendar: calendar, wifi: true, pending: true, settings: settings))
        precondition(UploadReminderRules.nextFallback(now: evening, settings: settings, state: late, calendar: calendar)?.first == at(20, 22))
        let off = settings.applying(["upload":false])!
        precondition(UploadReminderRules.nextFallback(now: evening, settings: off, state: state, calendar: calendar) == nil)
        precondition(!UploadReminderRules.inWindow(at(19, 19, 59), settings, calendar))
        precondition(!UploadReminderRules.inWindow(at(20, 0), settings, calendar))
        let custom = settings.applying(["startMinute":480, "endMinute":600])!
        precondition(UploadReminderRules.nextFallback(now: at(19, 7), settings: custom, state: .init(), calendar: calendar)?.first == at(19, 9))
        precondition(settings.applying(["upload":true, "endMinute":0]) == nil)
        precondition(settings.applying(["startMinute":true]) == nil)
        let kind = "backup.reminder.check"
        precondition(UploadReminderRules.isWake(["kind":kind, "aps":["content-available":1]]))
        precondition(!UploadReminderRules.isWake(["kind":kind, "aps":["content-available":true]]))
        precondition(!UploadReminderRules.isWake(["kind":kind, "aps":["content-available":1, "alert":"other"]]))
        print("上传提醒通过：本地时段、兜底、Wi-Fi、待传、当天已传、晚到推送、重启和跨日去重、设置与静默载荷。")
    }
}
