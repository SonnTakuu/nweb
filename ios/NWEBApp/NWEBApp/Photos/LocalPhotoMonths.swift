import Foundation

struct LocalPhotoMonths {
    let calendar: Calendar

    init(timeZone: TimeZone = .current) {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        self.calendar = calendar
    }

    func key(for date: Date) -> String {
        let components = calendar.dateComponents([.month, .year], from: date)
        return String(format: "%04d-%02d-01", components.year!, components.month!)
    }

    func interval(for key: String) -> DateInterval? {
        let parts = key.split(separator: "-")
        guard parts.count == 3, let year = Int(parts[0]), let month = Int(parts[1]),
              (1...9999).contains(year), (1...12).contains(month),
              let date = calendar.date(from: DateComponents(year: year, month: month, day: 1)),
              self.key(for: date) == key else { return nil }
        return calendar.dateInterval(of: .month, for: date)
    }

    /// A Live Photo or edited asset has several rows. A partial receipt is still local.
    static func backedUpIDs(in ledger: BackupLedger) -> Set<String> {
        let rows = ledger.rows("""
            SELECT local_id FROM items GROUP BY local_id
            HAVING MIN(state IN ('done','skipped')) = 1
            """)
        return Set(rows.compactMap { $0["local_id"] as? String })
    }

    static func page(count: Int, offset: Int, limit: Int) -> Range<Int> {
        let start = min(max(0, offset), count)
        return start..<(start + min(count - start, max(1, min(limit, 200))))
    }
}
