/// The API counts UTF-16 units. Reject long posts, shorten only metadata at grapheme boundaries.
enum ThoughtTextLimit {
    static let maximum = 300

    static func exceeds(_ text: String) -> Bool { text.utf16.count > maximum }

    static func metadata(_ text: String, maximum: Int) -> String {
        var remaining = maximum
        return String(text.prefix { character in
            remaining -= character.utf16.count
            return remaining >= 0
        })
    }
}
