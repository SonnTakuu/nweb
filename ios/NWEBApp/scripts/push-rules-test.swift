import Foundation

/// PushRules 的单元测试（Mac 上直接编译运行）：scripts/push-rules-test.sh
@main struct PushRulesTest {
    static func main() {
        var failed = 0
        func check(_ name: String, _ ok: @autoclosure () -> Bool) {
            if ok() { print("ok \(name)") } else { print("FAIL \(name)"); failed += 1 }
        }
        let canary = URL(string: "https://app.example.test")!
        let dev = URL(string: "http://localhost:9061")!

        // safePath：只认站内路径
        check("card path", PushRules.safePath("/chat/list?collab=card&card=C-12&ticket=T-3") == "/chat/list?collab=card&card=C-12&ticket=T-3")
        check("cards path", PushRules.safePath("/chat/list?collab=cards") != nil)
        check("root", PushRules.safePath("/") == "/")
        check("absolute https refused", PushRules.safePath("https://evil.example/x") == nil)
        check("protocol-relative refused", PushRules.safePath("//evil.example/x") == nil)
        check("backslash host refused", PushRules.safePath("/\\evil.example") == nil)
        check("inner backslash refused", PushRules.safePath("/a\\b") == nil)
        check("javascript refused", PushRules.safePath("javascript:alert(1)") == nil)
        check("relative refused", PushRules.safePath("chat/list") == nil)
        check("space refused", PushRules.safePath("/a b") == nil)
        check("newline refused", PushRules.safePath("/a\nb") == nil)
        check("tab refused", PushRules.safePath("/a\tb") == nil)
        check("control refused", PushRules.safePath("/a\u{0}b") == nil)
        check("empty refused", PushRules.safePath("") == nil)
        check("non-string refused", PushRules.safePath(42) == nil && PushRules.safePath(nil) == nil)
        check("500 ok", PushRules.safePath("/" + String(repeating: "a", count: 499)) != nil)
        check("501 refused", PushRules.safePath("/" + String(repeating: "a", count: 500)) == nil)

        // target：拼到当前服务器，主机/协议/端口必须一致
        check("target canary", PushRules.target(path: "/chat/list?collab=cards", base: canary)?.absoluteString == "https://app.example.test/chat/list?collab=cards")
        check("target dev keeps port", PushRules.target(path: "/x?y=1", base: dev)?.absoluteString == "http://localhost:9061/x?y=1")
        check("target userinfo trick stays on host", PushRules.target(path: "/@evil.example/x", base: canary)?.host == "app.example.test")
        check("target absolute refused", PushRules.target(path: "https://evil.example/", base: canary) == nil)
        check("target // refused", PushRules.target(path: "//evil.example/", base: canary) == nil)
        check("target dot-dot stays on host", PushRules.target(path: "/../../etc", base: canary)?.host == "app.example.test")
        check("target encoded slash stays on host", PushRules.target(path: "/%2F%2Fevil.example", base: canary)?.host == "app.example.test")

        // eventPayload：只挑字段，url 不合规就丢
        let p = PushRules.eventPayload(["kind": "collab.card", "url": "/chat/list?collab=card&card=C-1", "tag": "collab:cards",
                                        "ts": NSNumber(value: 1_763_430_000_000), "testId": "t-1", "aps": ["alert": "x"], "evil": "y"])
        check("payload keys", Set(p.keys) == ["kind", "url", "tag", "ts", "testId"])
        check("payload url kept", p["url"] as? String == "/chat/list?collab=card&card=C-1")
        let bad = PushRules.eventPayload(["kind": 3, "url": "https://evil.example", "tag": "t", "ts": "now"])
        check("payload bad url dropped", bad["url"] == nil)
        check("payload bad kind dropped", bad["kind"] == nil)
        check("payload bad ts dropped", bad["ts"] == nil)
        check("payload bool ts dropped", PushRules.eventPayload(["ts": NSNumber(value: true)])["ts"] == nil)
        check("payload long kind dropped", PushRules.eventPayload(["kind": String(repeating: "k", count: 201)])["kind"] == nil)
        check("payload empty", PushRules.eventPayload([:]).isEmpty)

        // hex / mask
        let tok = PushRules.hex(Data([0x0a, 0xff, 0x00, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde]))
        check("hex", tok == "0aff00123456789abcde")
        check("mask", PushRules.mask(tok) == "0aff…bcde（共 20 位）")
        check("mask hides middle", !PushRules.mask(tok).contains("123456"))
        check("mask nil", PushRules.mask(nil) == "（无）")
        check("mask short", PushRules.mask("abcd") == "••••")

        // environment
        func prov(_ ent: String) -> Data {
            Data(("\u{30}\u{82}garbage<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>Entitlements</key><dict>\(ent)</dict></dict></plist>tail").utf8)
        }
        check("env development → sandbox", PushRules.environment(provision: prov("<key>aps-environment</key><string>development</string>")) == "sandbox")
        check("env production", PushRules.environment(provision: prov("<key>aps-environment</key><string>production</string>")) == "production")
        check("env missing entitlement → none", PushRules.environment(provision: prov("<key>get-task-allow</key><true/>")) == "none")
        check("env no provision → production", PushRules.environment(provision: nil) == "production")
        check("env garbage → unknown", PushRules.environment(provision: Data("nope".utf8)) == "unknown")

        let settings = CandidateNotificationSettings()
        check("defaults", settings.health && settings.sora && settings.upload &&
              settings.startMinute == 1200 && settings.endMinute == 1440)
        let updated = settings.applying(["sora": false, "startMinute": 990])
        check("partial setting", updated?.sora == false && updated?.upload == true && updated?.startMinute == 990)
        check("invalid patch refused", settings.applying(["health": false, "startMinute": 1440]) == nil)
        check("invalid types refused", settings.applying(["upload": 1]) == nil &&
              settings.applying(["startMinute": 20.5]) == nil && settings.applying(["endMinute": true]) == nil)
        check("unsupported key refused", settings.applying(["time": 22]) == nil)
        let suite = "T056-Quota-" + UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let quota = HealthNotificationQuota(defaults: defaults)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 9 * 3600)!
        let day = calendar.date(from: DateComponents(year: 2026, month: 11, day: 19, hour: 23, minute: 59))!
        check("first notice", quota.reserve(at: day, calendar: calendar))
        let reopened = HealthNotificationQuota(defaults: UserDefaults(suiteName: suite)!)
        check("same day across reopen", !reopened.reserve(at: day.addingTimeInterval(20), calendar: calendar))
        let tomorrow = day.addingTimeInterval(60)
        check("local midnight resets quota", reopened.reserve(at: tomorrow, calendar: calendar))
        quota.release(day)
        check("late failure keeps new day's quota", !reopened.reserve(at: tomorrow, calendar: calendar))
        reopened.release(tomorrow)
        check("failed schedule frees reservation", reopened.reserve(at: tomorrow, calendar: calendar))
        let notice = PushRules.eventPayload(PushRules.healthCandidateInfo(id: "abc"))
        let target = PushRules.target(path: notice["url"] as? String ?? "", base: canary)
        check("tap opens feed at candidate", target?.path == "/posts/latest" && target?.fragment == "candidate=abc")

        // failureKind
        check("3000 → no_entitlement", PushRules.failureKind(domain: "NSCocoaErrorDomain", code: 3000) == "no_entitlement")
        check("other → register_failed", PushRules.failureKind(domain: "NSCocoaErrorDomain", code: 3010) == "register_failed")

        if failed > 0 { print("\(failed) FAILED"); exit(1) }
        print("all passed")
    }
}
