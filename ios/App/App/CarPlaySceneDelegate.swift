import CarPlay
import UIKit

/// CarPlay audio UI. Browse/play go through CarPlayBridge (web when ready,
/// native Subsonic + AVPlayer otherwise). Now Playing is driven by
/// NativeStreamPlayer / Media Session.
class CarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
    private struct Tab {
        let node: String
        let title: String
        let symbol: String
    }

    private let tabs = [
        Tab(node: "home", title: "Home", symbol: "house.fill"),
        Tab(node: "playlists", title: "Playlists", symbol: "music.note.list"),
        Tab(node: "albums", title: "Albums", symbol: "square.stack.fill"),
        Tab(node: "artists", title: "Artists", symbol: "music.mic"),
    ]

    private var interfaceController: CPInterfaceController?
    private var tabTemplates: [String: CPListTemplate] = [:]
    /// CarPlay caps audio apps at five templates in the navigation stack.
    private let maxDepth = 5

    func templateApplicationScene(
        _ templateApplicationScene: CPTemplateApplicationScene,
        didConnect interfaceController: CPInterfaceController
    ) {
        self.interfaceController = interfaceController
        AudioSessionCoordinator.prepareForCarPlay()
        // Flip native-only mode before any browse/play; also notifies JS so
        // HTML5 is muted even if AVAudioSession doesn't report .carAudio.
        CarPlayBridge.shared.setSceneConnected(true)
        CarPlayDiagnostics.log("scene", "connected")
        CarPlayDiagnostics.noteAudio()
        // CarPlay synthesizes a remote `play` on connect — suppress so a paused
        // phone doesn't suddenly start in the car. Explicit CarPlay taps still
        // go through NativeSubsonicClient.play (not MPRemoteCommandCenter).
        NativeStreamPlayer.shared.suppressRemotePlay(until: Date().addingTimeInterval(2.5))
        // Don't keep AirPlay/AVR as an external route while the car UI is up.
        NativeStreamPlayer.shared.setAllowsExternalPlayback(false)
        // Only transfer if the phone was already playing — never surprise-start.
        NativeSubsonicClient.adoptPhoneNowPlaying()
        // Best-effort phone scene for session sync later — not required to browse.
        CirrusWebHost.shared.ensureRunning()

        let templates = tabs.map { tab -> CPListTemplate in
            let template = CPListTemplate(title: tab.title, sections: [])
            template.tabTitle = tab.title
            template.tabImage = UIImage(systemName: tab.symbol)
            template.emptyViewTitleVariants = ["Loading…"]
            tabTemplates[tab.node] = template
            return template
        }
        let tabBar = CPTabBarTemplate(templates: Array(templates.prefix(CPTabBarTemplate.maximumTabCount)))
        tabBar.delegate = self
        interfaceController.setRootTemplate(tabBar, animated: false, completion: nil)

        let nowPlaying = CPNowPlayingTemplate.shared
        nowPlaying.isUpNextButtonEnabled = true
        nowPlaying.upNextTitle = "Up Next"
        nowPlaying.add(self)

        CarPlayBridge.shared.onInvalidate = { [weak self] in self?.reloadTabs() }
        reloadTabs()
    }

    func templateApplicationScene(
        _ templateApplicationScene: CPTemplateApplicationScene,
        didDisconnectInterfaceController interfaceController: CPInterfaceController
    ) {
        CPNowPlayingTemplate.shared.remove(self)
        CarPlayBridge.shared.onInvalidate = nil
        CarPlayBridge.shared.setSceneConnected(false)
        NativeStreamPlayer.shared.setAllowsExternalPlayback(true)
        CarPlayDiagnostics.log("scene", "disconnected")
        tabTemplates.removeAll()
        self.interfaceController = nil
    }

    // MARK: - Loading

    private func reloadTabs() {
        tabs.forEach { reloadTab($0.node) }
    }

    private func reloadTab(_ node: String) {
        guard let template = tabTemplates[node] else { return }
        CarPlayBridge.shared.request("browse", ["node": node]) { [weak self, weak template] result in
            guard let self, let template else { return }
            switch result {
            case .success(let page):
                template.emptyViewTitleVariants = [page["emptyMessage"] as? String ?? "Nothing here yet"]
                template.emptyViewSubtitleVariants = []
                template.updateSections(self.sections(for: page))
            case .failure(let failure):
                let retry = CPListItem(
                    text: "Try again",
                    detailText: failure.message,
                    image: CarPlayArtwork.symbolTile("arrow.clockwise")
                )
                retry.handler = { [weak self] _, done in
                    self?.reloadTab(node)
                    done()
                }
                template.updateSections([CPListSection(items: [retry])])
            }
        }
    }

    private func open(_ node: String, completion: @escaping () -> Void) {
        guard let interfaceController, interfaceController.templates.count < maxDepth else {
            completion()
            return
        }
        CarPlayBridge.shared.request("browse", ["node": node]) { [weak self] result in
            guard let self, let interfaceController = self.interfaceController else {
                completion()
                return
            }
            switch result {
            case .success(let page):
                let template = CPListTemplate(
                    title: page["title"] as? String ?? "",
                    sections: self.sections(for: page)
                )
                template.emptyViewTitleVariants = [page["emptyMessage"] as? String ?? "Nothing here yet"]
                interfaceController.pushTemplate(template, animated: true) { _, _ in completion() }
            case .failure(let failure):
                completion()
                self.showError(failure.message)
            }
        }
    }

    private func play(_ target: [String: Any], completion: @escaping () -> Void) {
        let node = target["node"] as? String ?? "?"
        let songId = target["songId"] as? String ?? ""
        CarPlayDiagnostics.log("play-tap", "node=\(node) songId=\(songId) keys=\(target.keys.sorted())")
        CarPlayBridge.shared.request("play", target) { [weak self] result in
            completion()
            switch result {
            case .success:
                CarPlayDiagnostics.log("play-tap", "bridge ok → now playing")
                self?.showNowPlaying()
            case .failure(let failure):
                CarPlayDiagnostics.log("play-tap", "bridge fail: \(failure.message)")
                self?.showError(failure.message)
            }
        }
    }

    // MARK: - Templates

    private func sections(for page: [String: Any]) -> [CPListSection] {
        let headers = page["artworkHeaders"] as? [String: String] ?? [:]
        let rawSections = (page["sections"] as? [[String: Any]] ?? [])
            .prefix(Int(CPListTemplate.maximumSectionCount))
        var budget = Int(CPListTemplate.maximumItemCount)
        var result: [CPListSection] = []
        for raw in rawSections where budget > 0 {
            let rows = (raw["items"] as? [[String: Any]] ?? []).prefix(budget)
            guard !rows.isEmpty else { continue }
            budget -= rows.count
            result.append(CPListSection(
                items: rows.map { makeItem($0, headers: headers) },
                header: raw["title"] as? String,
                sectionIndexTitle: nil
            ))
        }
        return result
    }

    private func makeItem(_ row: [String: Any], headers: [String: String]) -> CPListItem {
        let browse = row["browse"] as? String
        let play = row["play"] as? [String: Any]
        let placeholder = (row["symbol"] as? String).flatMap(CarPlayArtwork.symbolTile)
            ?? CarPlayArtwork.symbolTile("music.note")
        let item = CPListItem(
            text: row["title"] as? String ?? "",
            detailText: row["subtitle"] as? String,
            image: placeholder,
            accessoryImage: nil,
            accessoryType: browse != nil ? .disclosureIndicator : .none
        )
        item.isPlaying = row["playing"] as? Bool ?? false
        item.playingIndicatorLocation = .trailing
        if let url = row["artworkUrl"] as? String {
            CarPlayArtwork.shared.load(url, headers: headers) { [weak item] image in
                item?.setImage(image)
            }
        }
        item.handler = { [weak self] _, done in
            guard let self else { return done() }
            if let browse {
                self.open(browse, completion: done)
            } else if let play {
                self.play(play, completion: done)
            } else {
                done()
            }
        }
        return item
    }

    private func showNowPlaying() {
        guard let interfaceController else { return }
        let nowPlaying = CPNowPlayingTemplate.shared
        if interfaceController.topTemplate === nowPlaying { return }
        if interfaceController.templates.contains(where: { $0 === nowPlaying }) {
            interfaceController.pop(to: nowPlaying, animated: true, completion: nil)
        } else {
            interfaceController.pushTemplate(nowPlaying, animated: true, completion: nil)
        }
    }

    private func showError(_ message: String) {
        guard let interfaceController, interfaceController.presentedTemplate == nil else { return }
        let ok = CPAlertAction(title: "OK", style: .cancel) { [weak interfaceController] _ in
            interfaceController?.dismissTemplate(animated: true, completion: nil)
        }
        interfaceController.presentTemplate(
            CPAlertTemplate(titleVariants: [message], actions: [ok]),
            animated: true,
            completion: nil
        )
    }
}

extension CarPlaySceneDelegate: CPTabBarTemplateDelegate {
    func tabBarTemplate(_ tabBarTemplate: CPTabBarTemplate, didSelect selectedTemplate: CPTemplate) {
        guard let node = tabTemplates.first(where: { $0.value === selectedTemplate })?.key else { return }
        reloadTab(node)
    }
}

extension CarPlaySceneDelegate: CPNowPlayingTemplateObserver {
    func nowPlayingTemplateUpNextButtonTapped(_ nowPlayingTemplate: CPNowPlayingTemplate) {
        open("queue") {}
    }
}
