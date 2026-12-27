/// Reapply only this editor's changes when another device has updated the same entry.
struct ShelfEntryDraft: Equatable {
    var note: String
    var groups: Set<String>

    func reconciled(from original: Self, with latest: Self, available: Set<String>) -> Self {
        let added = groups.subtracting(original.groups)
        let removed = original.groups.subtracting(groups)
        return Self(note: note == original.note ? latest.note : note,
                    groups: latest.groups.union(added).subtracting(removed).intersection(available))
    }
}
