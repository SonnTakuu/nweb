import Foundation

@main struct HealthRulesTest {
    static func main() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let now = Date(timeIntervalSince1970: 1_700_006_400)
        let today = calendar.startOfDay(for: now)
        func day(_ n: Int) -> Date { calendar.date(byAdding: .day, value: n, to: today)! }
        func start(_ n: Int, _ hour: Int, _ minute: Int = 0) -> Date {
            calendar.date(bySettingHour: hour, minute: minute, second: 0, of: day(n))!
        }
        func history(_ count: Int = 7) -> [HealthDay] {
            (1...count).map { HealthDay(day: day(-$0), sleepStart: start(-$0 - 1, 23, 30), sleepMinutes: 420, hrv: 50) }
        }
        func kinds(_ input: [HealthDay], _ rules: HealthRules = HealthRules()) -> [String] {
            rules.generate(days: input, now: now, calendar: calendar).filter { calendar.isDate($0.at, inSameDayAs: today) }.map(\.kind)
        }
        func check(_ name: String, _ ok: @autoclosure () -> Bool) {
            guard ok() else { print("FAIL \(name)"); exit(1) }
            print("ok \(name)")
        }
        check("cross midnight earlier threshold", kinds(history() + [HealthDay(day: today, sleepStart: start(-1, 23), sleepMinutes: 450, hrv: 60, energy: 500, energyGoal: 500)]) == ["sleep_earlier"])
        check("sleep longer", kinds(history() + [HealthDay(day: today, sleepStart: start(-1, 23, 30), sleepMinutes: 450)]) == ["sleep_longer"])
        check("HRV threshold", kinds(history() + [HealthDay(day: today, hrv: 60)]) == ["hrv_higher"])
        check("insufficient history", kinds(history(6) + [HealthDay(day: today, sleepStart: start(-1, 22), sleepMinutes: 500, hrv: 80)]).isEmpty)
        check("move priority", kinds([HealthDay(day: today, energy: 500, energyGoal: 500, exercise: 30, exerciseGoal: 30, workoutMinutes: 10)]) == ["move_goal"])
        check("exercise goal", kinds([HealthDay(day: today, exercise: 30, exerciseGoal: 30, workoutMinutes: 10)]) == ["exercise_goal"])
        check("workout", kinds([HealthDay(day: today, workoutMinutes: 10)]) == ["workout"])
        check("invalid input", kinds([HealthDay(day: today, energy: .infinity, energyGoal: 1, exercise: 1, exerciseGoal: 0, workoutMinutes: -1)]).isEmpty)
        check("duplicate day emits one", kinds([HealthDay(day: today, workoutMinutes: 10), HealthDay(day: today, workoutMinutes: 20)]).count == 1)
        let midnightHistory = (1...7).map { HealthDay(day: day(-$0), sleepStart: start(-$0, 0, 15)) }
        check("earlier across midnight", kinds(midnightHistory + [HealthDay(day: today, sleepStart: start(-1, 23, 45))]) == ["sleep_earlier"])
        let stale = (29...35).map { HealthDay(day: day(-$0), hrv: 50) }
        check("exclude stale baseline", kinds(stale + [HealthDay(day: today, hrv: 60)]).isEmpty)
        check("future day excluded", HealthRules().generate(days: [HealthDay(day: day(1), workoutMinutes: 10)], now: now, calendar: calendar).isEmpty)
        var rules = HealthRules()
        rules.config.maxOutputCards = 2
        let many = (0...5).map { HealthDay(day: day(-$0), workoutMinutes: 10) }
        check("output limit", rules.generate(days: many, now: now, calendar: calendar).count == 2)
        rules.config.maxInputDays = 1
        check("input limit", rules.generate(days: many, now: now, calendar: calendar).count == 1)
        rules.config.minimumWorkoutMinutes = 20
        check("configuration", kinds([HealthDay(day: today, workoutMinutes: 10)], rules).isEmpty)
        let news = HealthRules().generate(days: history() + [HealthDay(day: today, hrv: 60)], now: now, calendar: calendar)
        let decoded = try JSONDecoder().decode([HealthNews].self, from: JSONEncoder().encode(news))
        check("codable", decoded.count == news.count)
        let tiny = (1...7).map { HealthDay(day: day(-$0), hrv: Double.leastNonzeroMagnitude) }
        check("tiny HRV must not overflow copy", kinds(tiny + [HealthDay(day: today, hrv: 60)]).isEmpty)
        check("subthreshold sleep", kinds(history() + [HealthDay(day: today, sleepStart: start(-1, 23, 1), sleepMinutes: 449, hrv: 59)]).isEmpty)
        check("zero goals excluded", kinds([HealthDay(day: today, energy: 500, energyGoal: 0, exercise: 30, exerciseGoal: 0)]).isEmpty)
        print("ALL OK")
    }
}
