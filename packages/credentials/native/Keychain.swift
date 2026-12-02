import Foundation
import Security

struct Input: Decodable { let operation: String; let key: String; let value: String? }
do {
    let input = try JSONDecoder().decode(Input.self, from: FileHandle.standardInput.readDataToEndOfFile())
    let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "dev.hh.proactive.credentials", kSecAttrAccount as String: input.key]
    var value: Any = NSNull()
    switch input.operation {
    case "read":
        var read = query; read[kSecReturnData as String] = true; read[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?; let status = SecItemCopyMatching(read as CFDictionary, &result)
        if status == errSecSuccess, let data = result as? Data, let text = String(data: data, encoding: .utf8) { value = text }
        else if status != errSecItemNotFound { exit(1) }
    case "write":
        guard let text = input.value else { exit(1) }
        let attributes: [String: Any] = [kSecValueData as String: Data(text.utf8)]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            var create = query; create[kSecValueData as String] = Data(text.utf8)
            guard SecItemAdd(create as CFDictionary, nil) == errSecSuccess else { exit(1) }
        } else if status != errSecSuccess { exit(1) }
    case "delete":
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { exit(1) }
    default: exit(1)
    }
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: ["value": value]))
} catch { exit(1) }
