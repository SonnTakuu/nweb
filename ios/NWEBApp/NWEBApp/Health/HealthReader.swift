import Foundation
import HealthKit

/// 原始样本只存在本轮查询的内存里。不存盘、不发给桥、不联网。
@MainActor
final class HealthReader {
    let store = HKHealthStore()
    static let sleep = HKObjectType.categoryType(forIdentifier: .sleepAnalysis)!
    static let hrv = HKObjectType.quantityType(forIdentifier: .heartRateVariabilitySDNN)!
    static let sampleTypes: [HKSampleType] = [sleep, hrv, HKObjectType.workoutType()]
    static let readTypes: Set<HKObjectType> = Set(sampleTypes + [HKObjectType.activitySummaryType()])

    enum ReadError: String, Error {
        case sample_limit, query_timeout, query_failed, locked
    }

    // 同时最多一条查询；一次刷新最多四条，每条有5秒截止时间。
    private func samples(_ type: HKSampleType, from: Date, to: Date) async throws -> [HKSample] {
        try await withCheckedThrowingContinuation { continuation in
            var finished = false
            let query = HKSampleQuery(sampleType: type,
                                      predicate: HKQuery.predicateForSamples(withStart: from, end: to, options: .strictEndDate),
                                      limit: 8193,
                                      sortDescriptors: [NSSortDescriptor(key: HKSampleSortIdentifierEndDate, ascending: false)]) { _, samples, error in
                Task { @MainActor in
                    guard !finished else { return }
                    finished = true
                    if error != nil {
                        continuation.resume(throwing: ReadError.query_failed)
                    } else if (samples?.count ?? 0) > 8192 {
                        continuation.resume(throwing: ReadError.sample_limit)
                    } else {
                        continuation.resume(returning: samples ?? [])
                    }
                }
            }
            store.execute(query)
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(5))
                guard !finished else { return }
                finished = true
                store.stop(query)
                continuation.resume(throwing: ReadError.query_timeout)
            }
        }
    }

    private func summaries(from: Date, to: Date, calendar: Calendar) async throws -> [HKActivitySummary] {
        try await withCheckedThrowingContinuation { continuation in
            var finished = false
            let components: Set<Calendar.Component> = [.era, .year, .month, .day]
            var start = calendar.dateComponents(components, from: from)
            var end = calendar.dateComponents(components, from: to)
            start.calendar = calendar
            end.calendar = calendar
            let predicate = HKQuery.predicate(forActivitySummariesBetweenStart: start, end: end)
            let query = HKActivitySummaryQuery(predicate: predicate) { _, summaries, error in
                Task { @MainActor in
                    guard !finished else { return }
                    finished = true
                    if error != nil {
                        continuation.resume(throwing: ReadError.query_failed)
                    } else if (summaries?.count ?? 0) > 30 {
                        continuation.resume(throwing: ReadError.sample_limit)
                    } else {
                        continuation.resume(returning: summaries ?? [])
                    }
                }
            }
            store.execute(query)
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(5))
                guard !finished else { return }
                finished = true
                store.stop(query)
                continuation.resume(throwing: ReadError.query_timeout)
            }
        }
    }

    func days(now: Date = Date(), calendar: Calendar = .current) async throws -> [HealthDay] {
        let today = calendar.startOfDay(for: now)
        let first = calendar.date(byAdding: .day, value: -29, to: today)!
        let sleepSamples = try await samples(Self.sleep, from: first, to: now)
        let hrvs = try await samples(Self.hrv, from: first, to: now)
        let workouts = try await samples(HKObjectType.workoutType(), from: first, to: now)
        let rings = try await summaries(from: first, to: today, calendar: calendar)
        var result: [Date: HealthDay] = [:]
        for offset in 0..<30 {
            let day = calendar.date(byAdding: .day, value: -offset, to: today)!
            result[day] = HealthDay(day: day)
        }

        // 睡眠按当地中午分界：前一日中午至当日中午算当日的夜间睡眠。
        // 只用asleep阶段（不含inBed/awake），不同来源/阶段的重叠区间取并集。
        let intervals = sleepSamples.compactMap { $0 as? HKCategorySample }.filter {
            [HKCategoryValueSleepAnalysis.asleepUnspecified.rawValue,
             HKCategoryValueSleepAnalysis.asleepCore.rawValue,
             HKCategoryValueSleepAnalysis.asleepDeep.rawValue,
             HKCategoryValueSleepAnalysis.asleepREM.rawValue].contains($0.value)
        }.map { HealthSleepInterval(start: $0.startDate, end: $0.endDate) }
        for sleep in HealthSleep.aggregate(intervals, now: now, calendar: calendar) {
            result[sleep.day]?.sleepStart = sleep.start
            result[sleep.day]?.sleepMinutes = sleep.minutes
        }
        let groups = Dictionary(grouping: hrvs.compactMap { $0 as? HKQuantitySample }) {
            calendar.startOfDay(for: $0.endDate)
        }
        for (day, values) in groups {
            let numbers = values.map { $0.quantity.doubleValue(for: .secondUnit(with: .milli)) }
                .filter { $0.isFinite && $0 >= 1 && $0 <= 1000 }
            if !numbers.isEmpty { result[day]?.hrv = numbers.reduce(0, +) / Double(numbers.count) }
        }
        for workout in workouts.compactMap({ $0 as? HKWorkout }) {
            let day = calendar.startOfDay(for: workout.endDate)
            // 一次运动，不把同日几个小运动相加。
            let minutes = max(result[day]?.workoutMinutes ?? 0, workout.duration / 60)
            result[day]?.workoutMinutes = minutes
        }
        for ring in rings {
            guard let date = calendar.date(from: ring.dateComponents(for: calendar)) else { continue }
            let day = calendar.startOfDay(for: date)
            result[day]?.energy = ring.activeEnergyBurned.doubleValue(for: .kilocalorie())
            result[day]?.energyGoal = ring.activeEnergyBurnedGoal.doubleValue(for: .kilocalorie())
            result[day]?.exercise = ring.appleExerciseTime.doubleValue(for: .minute())
            result[day]?.exerciseGoal = ring.exerciseTimeGoal?.doubleValue(for: .minute())
        }
        return result.values.sorted { $0.day > $1.day }
    }
}
