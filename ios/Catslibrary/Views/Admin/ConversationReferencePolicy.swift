/// The notebook and personal reference library have separate server contracts.
/// Counts use UTF-16, matching the API. Never shorten the original reply.
enum ConversationReferencePolicy {
    static let notebookLimit = 1_200
    static let personalLimit = 8_000

    static func title(for text: String) -> String {
        guard let line = text.split(whereSeparator: \.isNewline).first(where: {
            $0.contains { !$0.isWhitespace }
        }) else { return "" }
        var title = ""
        for character in line.drop(while: { $0.isWhitespace }).prefix(24) {
            let next = String(character)
            guard title.utf16.count + next.utf16.count <= 100 else { break }
            title += next
        }
        return title
    }

    static func fitsNotebook(_ text: String) -> Bool { text.utf16.count <= notebookLimit }
    static func fitsPersonalLibrary(_ text: String) -> Bool { text.utf16.count <= personalLimit }

    static func canInsert(_ text: String, result: String) -> Bool {
        result.utf16.count <= 8000 && !text.contains("\0") && text.contains { !$0.isWhitespace }
    }

    static func appending(_ text: String, label: String, to input: String) -> String {
        let quote = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            .map { "> " + $0 }.joined(separator: "\n")
        return input + (input.isEmpty ? "" : "\n\n") + "【" + label + "】\n" + quote + "\n\n"
    }
}
