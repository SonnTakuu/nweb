import Foundation

/// 一条记录代表醒来日；上游负责合并同一天及去除重叠睡眠样本。数值单位：分钟、ms、kcal。
struct HealthDay: Codable {
    var day: Date
    var sleepStart: Date? = nil
    var sleepMinutes: Double? = nil
    var hrv: Double? = nil
    var energy: Double? = nil
    var energyGoal: Double? = nil
    var exercise: Double? = nil
    var exerciseGoal: Double? = nil
    var workoutMinutes: Double? = nil
}

struct HealthNews: Codable {
    var id: String
    var kind: String
    var text: String
    var numbers: [String: Double]
    var at: Date
}

/// 纯本地计算：不读写文件、不联网。仅输出有限的聚合数字，不包含原始样本。
struct HealthRules {
    struct Config {
        var baselineDays = 28
        var minimumHistory = 7
        var sleepEarlierMinutes = 30.0
        var sleepLongerMinutes = 30.0
        var hrvIncrease = 0.20
        var minimumWorkoutMinutes = 10.0
        var maxInputDays = 4096
        var maxOutputCards = 30
    }
    var config = Config()

    func generate(days: [HealthDay], now: Date, calendar: Calendar) -> [HealthNews] {
        // 硬上限不受配置影响。超出输入截断；调用方应先将最近记录排在前面。
        let inputLimit = max(0, min(config.maxInputDays, 4096))
        let outputLimit = max(0, min(config.maxOutputCards, 366))
        let window = max(1, min(config.baselineDays, 366))
        let minimum = max(7, min(config.minimumHistory, 366))
        guard outputLimit > 0, now.timeIntervalSince1970.isFinite else { return [] }
        let today = calendar.startOfDay(for: now)
        guard let oldest = calendar.date(byAdding: .day, value: -(366 + window), to: today) else { return [] }
        var byDay: [Date: HealthDay] = [:]
        for item in days.prefix(inputLimit) {
            guard item.day.timeIntervalSince1970.isFinite else { continue }
            let day = calendar.startOfDay(for: item.day)
            guard day >= oldest, day <= today, byDay[day] == nil else { continue }
            byDay[day] = item
        }
        let ordered = byDay.keys.sorted(by: >)
        func valid(_ value: Double?, max limit: Double) -> Double? {
            guard let value, value.isFinite, value >= 0, value <= limit else { return nil }
            return value
        }
        func positive(_ value: Double?, max limit: Double) -> Double? {
            guard let value = valid(value, max: limit), value > 0 else { return nil }
            return value
        }
        func bedtime(_ item: HealthDay, _ day: Date) -> Double? {
            guard let date = item.sleepStart, date.timeIntervalSince1970.isFinite else { return nil }
            let startDay = calendar.startOfDay(for: date)
            let difference = calendar.dateComponents([.day], from: day, to: startDay).day
            guard difference == -1 || difference == 0 else { return nil }
            let c = calendar.dateComponents([.hour, .minute, .second], from: date)
            guard let hour = c.hour, let minute = c.minute, let second = c.second else { return nil }
            return Double((difference ?? 0) * 1440 + hour * 60 + minute) + Double(second) / 60
        }
        func mean(_ values: [Double]) -> Double? {
            guard values.count >= minimum else { return nil }
            return values.reduce(0, +) / Double(values.count)
        }
        func threshold(_ value: Double, fallback: Double, upper: Double) -> Double {
            value.isFinite ? max(0, min(value, upper)) : fallback
        }
        let earlier = threshold(config.sleepEarlierMinutes, fallback: 30, upper: 1440)
        let longer = threshold(config.sleepLongerMinutes, fallback: 30, upper: 1440)
        let increase = threshold(config.hrvIncrease, fallback: 0.2, upper: 10)
        let workoutMinimum = threshold(config.minimumWorkoutMinutes, fallback: 10, upper: 1440)
        var result: [HealthNews] = []
        for day in ordered {
            guard result.count < outputLimit, let current = byDay[day],
                  let first = calendar.date(byAdding: .day, value: -window, to: day) else { continue }
            let past = ordered.filter { $0 >= first && $0 < day }
            let starts = past.compactMap { date in byDay[date].flatMap { bedtime($0, date) } }
            let lengths = past.compactMap { byDay[$0].flatMap { positive($0.sleepMinutes, max: 1440) } }
            let hrvs = past.compactMap { byDay[$0].flatMap { positive($0.hrv, max: 1000) } }.filter { $0 >= 1 }
            var kind = ""
            var text = ""
            var numbers: [String: Double] = [:]
            if let value = bedtime(current, day), let baseline = mean(starts), baseline - value >= earlier {
                kind = "sleep_earlier"
                let minutes = (baseline - value).rounded()
                text = "这次比平时早睡了\(Int(minutes))分钟。"
                numbers = ["earlierMinutes": minutes]
            } else if let value = positive(current.sleepMinutes, max: 1440), let baseline = mean(lengths), value - baseline >= longer {
                kind = "sleep_longer"
                let extra = (value - baseline).rounded()
                let total = Int(value.rounded())
                let hours = total / 60
                let minutes = total % 60
                let duration = (hours > 0 ? "\(hours)小时" : "") + (minutes > 0 || hours == 0 ? "\(minutes)分钟" : "")
                text = "这次睡了\(duration)，比平时多睡了\(Int(extra))分钟。"
                numbers = ["sleepMinutes": value.rounded(), "extraMinutes": extra]
            } else if let value = positive(current.hrv, max: 1000), value >= 1, let baseline = mean(hrvs), value >= baseline * (1 + increase) {
                kind = "hrv_higher"
                let percent = ((value / baseline - 1) * 100).rounded()
                text = "这次量到的心跳间隔，起伏比平时大了\(Int(percent))%。"
                numbers = ["increasePercent": percent]
            } else if let value = valid(current.energy, max: 100_000), let goal = positive(current.energyGoal, max: 100_000), value >= goal {
                kind = "move_goal"
                text = "这天活动消耗了\(Int(value.rounded()))千卡，完成了我的目标！"
                numbers = ["energyKcal": value.rounded(), "goalKcal": goal.rounded()]
            } else if let value = valid(current.exercise, max: 1440), let goal = positive(current.exerciseGoal, max: 1440), value >= goal {
                kind = "exercise_goal"
                text = "这天运动了\(Int(value.rounded()))分钟，完成了我的目标！"
                numbers = ["minutes": value.rounded(), "goalMinutes": goal.rounded()]
            } else if let value = positive(current.workoutMinutes, max: 1440), value >= workoutMinimum {
                kind = "workout"
                text = "完成了一次\(Int(value.rounded()))分钟的运动！"
                numbers = ["minutes": value.rounded()]
            }
            if !kind.isEmpty {
                // ID 基于日历日与规则，方便本地去重；不编码用户原始数据。
                let parts = calendar.dateComponents([.era, .year, .month, .day], from: day)
                let id = "\(parts.era ?? 0)-\(parts.year ?? 0)-\(parts.month ?? 0)-\(parts.day ?? 0)-\(kind)"
                result.append(HealthNews(id: id, kind: kind, text: text, numbers: numbers, at: day))
            }
        }
        return result
    }
}
