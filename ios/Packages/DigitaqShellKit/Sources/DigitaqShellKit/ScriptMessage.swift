import Foundation
import WebKit

public struct ScriptMessage {
    public let type: String
    public let id: Any?
    public let payload: [String: Any]
    public let origin: WKSecurityOrigin
    public let port: Int?

    @MainActor
    public init?(_ message: WKScriptMessage, isAppOrigin: (String, String, Int?) -> Bool) {
        guard message.frameInfo.isMainFrame else { return nil }
        let origin = message.frameInfo.securityOrigin
        let port: Int? = origin.port == 0 ? nil : origin.port
        guard origin.protocol == "nweb-offline" || isAppOrigin(origin.protocol, origin.host, port) else { return nil }
        var body = message.body
        if let s = body as? String, let d = s.data(using: .utf8), let o = try? JSONSerialization.jsonObject(with: d) { body = o }
        guard let dict = body as? [String: Any], let type = dict["type"] as? String else { return nil }
        self.type = type
        self.id = dict["id"]
        self.payload = dict["payload"] as? [String: Any] ?? [:]
        self.origin = origin
        self.port = port
    }

    public static func replyScript(id: Any, result: [String: Any]) -> String {
        let idJSON = ShellJSON.encode([id])
        let resJSON = ShellJSON.encode(result)
        return "try{window.__nwebNativeReply((\(idJSON))[0],\(resJSON))}catch(e){}"
    }

    public static let helperScript = """
    (function(){if(window.NWEB_NATIVE_CALL)return;var seq=0,pend={};
    if(!window.__nwebNativeReply)window.__nwebNativeReply=function(id,r){var p=pend[id];if(!p)return;delete pend[id];if(r&&r.ok)p[0](r.data);else p[1](new Error(r&&r.error||'native_error'))};
    window.NWEB_NATIVE_CALL=function(type,payload){return new Promise(function(res,rej){var id='n'+(++seq);pend[id]=[res,rej];
    try{window.webkit.messageHandlers.nweb.postMessage({type:type,id:id,payload:payload||{}})}catch(e){delete pend[id];rej(e)}})}})();
    """

}
