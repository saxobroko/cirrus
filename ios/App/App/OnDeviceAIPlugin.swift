import Capacitor
import Foundation

#if canImport(FoundationModels)
import FoundationModels
#endif

/// On-device Apple Intelligence → Navidrome smart-playlist rules.
/// Free / private; requires iOS 26+ with Apple Intelligence enabled.
@objc(OnDeviceAIPlugin)
public class OnDeviceAIPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "OnDeviceAIPlugin"
    public let jsName = "OnDeviceAI"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "availability", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "generateSmartPlaylist", returnType: CAPPluginReturnPromise),
    ]

    @objc func availability(_ call: CAPPluginCall) {
        #if canImport(FoundationModels)
        if #available(iOS 26.0, *) {
            call.resolve(Self.availabilityPayload())
            return
        }
        #endif
        call.resolve([
            "status": "unavailable",
            "reason": "Needs iOS 26+ with Apple Intelligence",
        ])
    }

    @objc func generateSmartPlaylist(_ call: CAPPluginCall) {
        guard let prompt = call.getString("prompt")?.trimmingCharacters(in: .whitespacesAndNewlines),
              !prompt.isEmpty else {
            call.reject("prompt required")
            return
        }

        #if canImport(FoundationModels)
        if #available(iOS 26.0, *) {
            Task {
                do {
                    let result = try await Self.generate(prompt: prompt)
                    call.resolve(result)
                } catch {
                    call.reject(error.localizedDescription)
                }
            }
            return
        }
        #endif
        call.reject("Apple Intelligence is not available on this device")
    }

    #if canImport(FoundationModels)
    @available(iOS 26.0, *)
    private static func availabilityPayload() -> [String: Any] {
        let model = SystemLanguageModel.default
        switch model.availability {
        case .available:
            return ["status": "ready", "reason": ""]
        case .unavailable(.deviceNotEligible):
            return ["status": "unavailable", "reason": "This iPhone doesn’t support Apple Intelligence"]
        case .unavailable(.appleIntelligenceNotEnabled):
            return [
                "status": "unavailable",
                "reason": "Turn on Apple Intelligence in Settings → Apple Intelligence & Siri",
            ]
        case .unavailable(.modelNotReady):
            return ["status": "preparing", "reason": "Apple Intelligence is still downloading"]
        case .unavailable(let other):
            return ["status": "unavailable", "reason": String(describing: other)]
        @unknown default:
            return ["status": "unavailable", "reason": "Apple Intelligence unavailable"]
        }
    }

    @available(iOS 26.0, *)
    private static func generate(prompt: String) async throws -> [String: Any] {
        let model = SystemLanguageModel.default
        guard case .available = model.availability else {
            let payload = availabilityPayload()
            throw NSError(
                domain: "cirrus.OnDeviceAI",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: payload["reason"] as? String ?? "Unavailable"]
            )
        }

        let instructions = """
        You convert a natural-language music playlist request into a Navidrome smart-playlist.
        Return a short playlist name, optional comment, and filter rules using ONLY these fields:
        title, artist, albumartist, album, genre, mood, year, duration, bpm, comment, lyrics,
        explicitstatus, loved, rating, playcount, lastplayed, dateadded, compilation.

        Operators: is, isNot, contains, notContains, startsWith, endsWith, gt, lt, inTheRange,
        inTheLast, notInTheLast (days), isPresent, isMissing.

        matchMode is "all" (every condition) or "any" (at least one).
        Prefer theme/genre/mood/bpm as hard filters. If the user says prefer Favourited or liked,
        boost via sort (-rating) or add loved/rating inside the theme — do not return only loved=true
        unless they asked for all favourites. For work/office/coworkers/public, prefer clean
        explicitstatus and mainstream genres; keep niche personal taste out unless asked.
        limit: 50–200 unless they ask for more. sort examples: -rating, random, -playcount, lastplayed.
        value is a string (use "true"/"false" for booleans, numbers as digits). valueHigh is only
        for inTheRange (low..high).
        """

        let session = LanguageModelSession(instructions: instructions)
        let draft = try await session.respond(
            to: prompt,
            generating: AiSmartPlaylist.self
        ).content

        let rules = draft.toRulesDictionary()
        let rulesData = try JSONSerialization.data(withJSONObject: rules, options: [])
        let rulesJson = String(data: rulesData, encoding: .utf8) ?? "{}"

        return [
            "name": draft.name.trimmingCharacters(in: .whitespacesAndNewlines),
            "comment": draft.comment.trimmingCharacters(in: .whitespacesAndNewlines),
            "rulesJson": rulesJson,
        ]
    }
    #endif
}

#if canImport(FoundationModels)
@available(iOS 26.0, *)
@Generable
struct AiSmartPlaylist {
    @Guide(description: "Short playlist title")
    var name: String

    @Guide(description: "Optional one-line description")
    var comment: String

    @Guide(description: "all = every condition must match; any = at least one")
    var matchMode: String

    @Guide(description: "1–8 filter conditions")
    var conditions: [AiSmartCondition]

    @Guide(description: "Sort field, optionally prefixed with - for descending, or random")
    var sort: String

    @Guide(description: "Max tracks, 0 for no limit")
    var limit: Int
}

@available(iOS 26.0, *)
@Generable
struct AiSmartCondition {
    @Guide(description: "Library field id, e.g. genre, loved, rating, bpm, explicitstatus")
    var field: String

    @Guide(description: "Operator id, e.g. is, contains, gt, inTheRange, inTheLast")
    var op: String

    @Guide(description: "Primary value as a string")
    var value: String

    @Guide(description: "High end for inTheRange; empty otherwise")
    var valueHigh: String
}

@available(iOS 26.0, *)
extension AiSmartPlaylist {
    func toRulesDictionary() -> [String: Any] {
        let allowedFields: Set<String> = [
            "title", "artist", "albumartist", "album", "genre", "mood", "year", "duration",
            "bpm", "comment", "lyrics", "explicitstatus", "loved", "rating", "playcount",
            "lastplayed", "dateadded", "compilation", "hascoverart", "averagerating",
        ]
        let allowedOps: Set<String> = [
            "is", "isNot", "contains", "notContains", "startsWith", "endsWith",
            "gt", "lt", "inTheRange", "inTheLast", "notInTheLast", "isPresent", "isMissing",
        ]

        let boolFields: Set<String> = ["loved", "compilation", "hascoverart"]
        let numberFields: Set<String> = [
            "year", "duration", "bpm", "rating", "playcount", "averagerating",
        ]
        let dateRelOps: Set<String> = ["inTheLast", "notInTheLast"]

        var nodes: [[String: Any]] = []
        for c in conditions {
            let field = c.field.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let op = c.op.trimmingCharacters(in: .whitespacesAndNewlines)
            guard allowedFields.contains(field), allowedOps.contains(op) else { continue }

            let raw = c.value.trimmingCharacters(in: .whitespacesAndNewlines)
            let high = c.valueHigh.trimmingCharacters(in: .whitespacesAndNewlines)

            if op == "isPresent" || op == "isMissing" {
                nodes.append([op: [field: true]])
                continue
            }

            let value: Any
            if op == "inTheRange" {
                if numberFields.contains(field) {
                    value = [Double(raw) ?? 0, Double(high.isEmpty ? raw : high) ?? 0]
                } else {
                    value = [raw, high.isEmpty ? raw : high]
                }
            } else if dateRelOps.contains(op) {
                value = max(1, Int(Double(raw) ?? 30))
            } else if boolFields.contains(field) {
                value = ["true", "1", "yes"].contains(raw.lowercased())
            } else if numberFields.contains(field) {
                value = Double(raw) ?? 0
            } else {
                value = raw
            }

            nodes.append([op: [field: value]])
        }

        let mode = matchMode.lowercased() == "any" ? "any" : "all"
        var rules: [String: Any] = [mode: nodes.isEmpty ? [["is": ["loved": true]]] : nodes]

        let sortTrim = sort.trimmingCharacters(in: .whitespacesAndNewlines)
        if !sortTrim.isEmpty {
            rules["sort"] = sortTrim
        }
        if limit > 0 {
            rules["limit"] = min(limit, 2000)
        }
        return rules
    }
}
#endif
