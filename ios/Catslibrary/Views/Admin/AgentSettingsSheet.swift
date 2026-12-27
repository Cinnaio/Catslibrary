import SwiftUI
import CatslibraryCore

enum AgentScale: String, CaseIterable, Identifiable {
    case off, auto, explicit
    var id: String { rawValue }
    var title: String {
        switch self {
        case .off: "关闭"
        case .auto: "自动"
        case .explicit: "成人向"
        }
    }

    init(_ preferences: AIAgentPreferences) {
        self = preferences.automaticScale == true ? .auto : (preferences.adultContentMode == "explicit" ? .explicit : .off)
    }

    func preferences(confirmed: Bool) -> AIAgentPreferences {
        var result = AIAgentPreferences()
        result.automaticScale = self == .auto ? true : nil
        result.adultContentMode = self == .explicit ? "explicit" : "off"
        result.adultCharactersConfirmed = self != .off && confirmed
        if self == .explicit { result.intimacyWeight = "medium" }
        return result
    }
}

struct AgentScaleDefaults {
    let prefix: String
    init(userID: String) {
        prefix = "agent.scale.\(ServerConfig.serverURL).\(userID)."
    }

    var fallback: AIAgentPreferences {
        let store = UserDefaults.standard
        let previous = store.bool(forKey: prefix + "remember") ? store.string(forKey: prefix + "last") : nil
        let scale = AgentScale(rawValue: previous ?? store.string(forKey: prefix + "default") ?? "") ?? .auto
        let confirmed = store.bool(forKey: prefix + "confirmed")
        return (scale == .explicit && !confirmed ? AgentScale.auto : scale).preferences(confirmed: confirmed)
    }

    func remember(_ preferences: AIAgentPreferences) {
        let store = UserDefaults.standard
        guard store.bool(forKey: prefix + "remember") else { return }
        store.set(AgentScale(preferences).rawValue, forKey: prefix + "last")
    }

    @MainActor static func requestFields(token: String) throws -> [String: Any] {
        guard APIClient.shared.token == token, let user = AppState.shared.user else { throw CancellationError() }
        let defaults = Self(userID: user.id)
        let encoded = try JSONEncoder().encode(defaults.fallback)
        return ["fallbackPreferences": try JSONSerialization.jsonObject(with: encoded),
                "inheritBookScale": !UserDefaults.standard.bool(forKey: defaults.prefix + "ignoreBook")]
    }
}

struct AgentScaleDefaultsView: View {
    @AppStorage private var scale: AgentScale
    @AppStorage private var remember: Bool
    @AppStorage private var ignoreBook: Bool
    @AppStorage private var confirmed: Bool
    private let prefix: String

    init(userID: String) {
        let key = AgentScaleDefaults(userID: userID).prefix
        prefix = key
        _scale = AppStorage(wrappedValue: .auto, key + "default")
        _remember = AppStorage(wrappedValue: false, key + "remember")
        _ignoreBook = AppStorage(wrappedValue: false, key + "ignoreBook")
        _confirmed = AppStorage(wrappedValue: false, key + "confirmed")
    }

    var body: some View {
        AgentPanelForm {
            Section {
                Picker("默认对话尺度", selection: $scale) {
                    ForEach(AgentScale.allCases) { option in
                        Text(option.title).tag(option).disabled(option == .explicit && (!confirmed || ContentAccessStore.shared.mode != "adult"))
                    }
                }
                .themedMenuPicker()
                Toggle("记住上次选择", isOn: $remember)
                Toggle("优先使用本书的尺度", isOn: Binding(get: { !ignoreBook }, set: { ignoreBook = !$0 }))
            } footer: {
                Text("用于本机当前账号的新对话。关联作品时，当前对话手动设置的尺度优先，其次才使用本书或个人默认值。已有对话保持原设置。")
            }
            Section {
                Toggle("我确认成人向创作涉及的角色均为成年人", isOn: $confirmed)
                    .disabled(!confirmed && ContentAccessStore.shared.mode != "adult")
            } footer: {
                Text("选择成人向或允许自动模式生成成人向草稿前需确认。仅在账号处于成人内容模式时生效。书库查阅仍按账号权限。")
            }
        }
        .navigationTitle("AI 对话设置")
        .onChange(of: confirmed) { _, value in if !value && scale == .explicit { scale = .auto } }
        .onChange(of: scale) { _, _ in UserDefaults.standard.removeObject(forKey: prefix + "last") }
        .onChange(of: remember) { _, _ in UserDefaults.standard.removeObject(forKey: prefix + "last") }
    }
}

struct AgentSettingsSheet: View {
    let model: AdminAIAgentConversationModel
    @Environment(\.dismiss) private var dismiss
    private struct Settings: Equatable {
        let brief: String
        let preferences: AIAgentPreferences
        let useForNewConversations: Bool
    }
    @State private var original: Settings
    private var changed: Bool {
        original != Settings(brief: brief, preferences: preferences, useForNewConversations: useForNewConversations)
    }
    @State private var brief: String
    @State private var preferences: AIAgentPreferences
    @State private var updatedAt: Int64
    @State private var bookSettingsRevision: Int?
    @State private var useForNewConversations = true
    @State private var saving = false
    @State private var error: String?
    @FocusState private var briefFocused: Bool

    init(model: AdminAIAgentConversationModel, requestedScale: AgentScale? = nil) {
        self.model = model
        _original = State(initialValue: Settings(brief: model.session.brief, preferences: model.session.contentPreferences,
                                                 useForNewConversations: requestedScale == nil))
        _brief = State(initialValue: model.session.brief)
        _preferences = State(initialValue: requestedScale?.preferences(confirmed: false) ?? model.session.contentPreferences)
        _useForNewConversations = State(initialValue: requestedScale == nil)
        _updatedAt = State(initialValue: model.session.updatedAt)
        _bookSettingsRevision = State(initialValue: model.session.bookSettingsRevision)
    }

    var body: some View {
        NavigationStack {
            AgentSelectionList("会话设置", detail: model.session.novelTitle.isEmpty ? "当前作品" : model.session.novelTitle) {
                AgentPanelFact(title: "续写起点", value: anchorTitle)
                VStack(alignment: .leading, spacing: 6) {
                    AgentInputField("创作约定", isFocused: briefFocused) {
                        TextField("文风、情节方向、需要保留的设定…", text: $brief, axis: .vertical)
                            .lineLimit(5...12).focused($briefFocused)
                            .accessibilityLabel("创作约定")
                    }
                    Text("\(brief.utf16.count) / 4000")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(brief.utf16.count > 4000 ? AppTheme.danger : ReadingSpace.profileMuted)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                }
                Section {
                    contentModePicker.pickerStyle(.menu)
                    if AgentScale(preferences) != .off {
                        Toggle("我确认涉及成人内容的角色均为成年人", isOn: $preferences.adultCharactersConfirmed)
                            .disabled(!preferences.adultCharactersConfirmed && ContentAccessStore.shared.mode != "adult")
                        if ContentAccessStore.shared.mode != "adult" {
                            AgentPanelNotice("当前处于安全模式，本轮使用常规尺度。")
                        } else if preferences.automaticScale == true {
                            AgentPanelNotice("确认后，仅在明确要求成人向创作时使用成人向草稿。普通情节按常规创作。")
                        }
                    }
                    if preferences.adultContentMode == "explicit" {
                        AppAdaptiveRow(spacing: 12) {
                            Text("亲密描写比重").frame(maxWidth: .infinity, alignment: .leading)
                            Picker("亲密描写比重", selection: $preferences.intimacyWeight) {
                                Text("少量").tag("low")
                                Text("适中").tag("medium")
                                Text("较多").tag("high")
                            }
                            .themedMenuPicker().labelsHidden().accessibilityLabel("亲密描写比重")
                        }
                        .frame(minHeight: 44)
                        AppAdaptiveRow(spacing: 12) {
                            Text("叙事约束").frame(maxWidth: .infinity, alignment: .leading)
                            Picker("叙事约束", selection: Binding(get: { preferences.consentRuleTier ?? "default" }, set: { preferences.consentRuleTier = $0 })) {
                                Text("默认规则").tag("default")
                                Text("虚构非自愿情节").tag("fictional_nonconsent")
                            }
                            .themedMenuPicker().labelsHidden().accessibilityLabel("叙事约束")
                        }
                        .frame(minHeight: 44)
                    }
                } header: {
                    Text("内容偏好")
                } footer: {
                    Text("作品发布仍遵循现有分级规则。")
                }
                if bookSettingsRevision != nil {
                    Section("下次创作") {
                        Toggle(isOn: $useForNewConversations) {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("设为本书新对话的默认设置").font(.subheadline.weight(.medium))
                                Text("已有对话继续使用各自的设置。")
                                    .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                            }
                            .fixedSize(horizontal: false, vertical: true)
                        }
                        .disabled(saving || model.working || model.replying || model.sending)
                    }
                }
                if model.replying { AgentPanelNotice("请等待或停止当前回复后再保存设置。") }
                if let error {
                    VStack(alignment: .leading, spacing: 14) {
                        AgentPanelNotice(error, isError: true)
                        Button("载入最新设置，替换当前编辑") { Task { await reload() } }
                            .buttonStyle(AgentPanelButtonStyle())
                            .disabled(saving || model.working)
                    }
                }
            }
            .disabled(saving)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { EditorCancelButton(changed: changed, busy: saving) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        briefFocused = false
                        Task { await save() }
                    } label: {
                        HStack(spacing: 6) { Text("保存"); if saving { ProgressView() } }
                    }
                    .disabled(saving || model.working || model.replying || model.sending || brief.utf16.count > 4000
                              || (preferences.adultContentMode == "explicit" && !preferences.adultCharactersConfirmed)
                              || (brief == model.session.brief && preferences == model.session.contentPreferences
                                  && !(useForNewConversations && bookSettingsRevision != nil)))
                }
            }
            .interactiveDismissDisabled(saving || changed)
        }
        .presentationBackground(ReadingSpace.profilePaper)
        .presentationDragIndicator(.visible)
    }

    private var contentModePicker: some View {
        Picker("对话尺度", selection: Binding(get: { AgentScale(preferences) }, set: { scale in
            if scale != AgentScale(preferences) {
                preferences = scale.preferences(confirmed: preferences.adultCharactersConfirmed)
            }
        })) {
            Text("关闭").tag(AgentScale.off)
            if model.session.automaticScaleAvailable == true { Text("自动").tag(AgentScale.auto) }
            Text("成人向").tag(AgentScale.explicit).disabled(ContentAccessStore.shared.mode != "adult")
        }
    }

    private var anchorTitle: String {
        if !model.session.anchorTitle.isEmpty { return model.session.anchorTitle }
        return model.session.afterChapterId.isEmpty ? "从头创作" : "原章节不可用"
    }

    private func save() async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        do {
            try await model.saveSettings(brief: brief, preferences: preferences, updatedAt: updatedAt,
                                         bookSettingsRevision: useForNewConversations ? bookSettingsRevision : nil)
            AgentScaleDefaults(userID: model.userID).remember(model.session.contentPreferences)
            dismiss()
        } catch { self.error = AppCopy.friendlyError(error) }
    }

    private func reload() async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        await model.refresh()
        guard model.loadError == nil, model.isCurrentAccount else { error = model.loadError; return }
        brief = model.session.brief
        preferences = model.session.contentPreferences
        original = Settings(brief: brief, preferences: preferences, useForNewConversations: useForNewConversations)
        updatedAt = model.session.updatedAt
        bookSettingsRevision = model.session.bookSettingsRevision
        error = nil
    }
}

struct LibrarySettingsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var draft: LibraryDialogSettings
    @State private var original: LibraryDialogSettings
    private var changed: Bool { draft != original }

    init(draft: LibraryDialogSettings, save: @escaping (LibraryDialogSettings) async throws -> Void) {
        _draft = State(initialValue: draft)
        _original = State(initialValue: draft)
        self.save = save
    }
    let save: (LibraryDialogSettings) async throws -> Void
    @State private var saving = false
    @State private var failure = ""

    private var scale: AgentScale { AgentScale(draft.contentPreferences) }
    private var adult: Bool { ContentAccessStore.shared.mode == "adult" }

    var body: some View {
        NavigationStack {
            AgentPanelForm {
                Section {
                    Picker("对话尺度", selection: Binding(get: { scale }, set: { value in
                        draft.contentPreferences = value.preferences(confirmed: draft.contentPreferences.adultCharactersConfirmed)
                        draft.overrideScale = true
                    })) {
                        ForEach(AgentScale.allCases) { option in
                            Text(option.title).tag(option).disabled(option == .explicit && !adult)
                        }
                    }
                    if scale != .off {
                        Toggle("我确认成人向创作涉及的角色均为成年人", isOn: $draft.contentPreferences.adultCharactersConfirmed)
                            .disabled(!adult && !draft.contentPreferences.adultCharactersConfirmed)
                            .onChange(of: draft.contentPreferences.adultCharactersConfirmed) { _, _ in draft.overrideScale = true }
                    }
                } footer: {
                    Text(adult ? "自动模式只在本轮明确要求且已确认角色成年时用于成人向创作。" : "当前处于安全模式，回复按常规尺度生成。")
                }
                Section {
                    TextField("例如，用第一人称，保留人物的口头禅", text: $draft.brief, axis: .vertical)
                        .lineLimit(4...12)
                } header: { Text("创作约定") } footer: {
                    Text("最多 4000 字。关联作品时会带入新会话，不会改写作品默认设置。")
                }
                if !failure.isEmpty { Text(failure).foregroundStyle(ReadingSpace.ink) }
            }
            .disabled(saving)
            .navigationTitle("会话设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { EditorCancelButton(changed: changed, busy: saving) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        saving = true
                        Task {
                            defer { saving = false }
                            do { try await save(draft); dismiss() }
                            catch { failure = error.localizedDescription }
                        }
                    }
                    .disabled(saving || draft.brief.utf16.count > 4000 ||
                              (scale == .explicit && (!adult || !draft.contentPreferences.adultCharactersConfirmed)))
                }
            }
            .interactiveDismissDisabled(saving || changed)
        }
        .presentationBackground(ReadingSpace.profilePaper)
    }
}
