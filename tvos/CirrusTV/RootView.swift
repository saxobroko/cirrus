import SwiftUI

struct RootView: View {
    @StateObject private var app = AppModel()

    var body: some View {
        Group {
            if app.signedIn, let player = app.player {
                RemoteView(player: player)
            } else {
                LoginView(
                    apiBase: $app.apiBase,
                    username: $app.username,
                    password: $app.password,
                    error: app.error,
                    busy: app.busy,
                    onSubmit: app.signIn
                )
            }
        }
    }
}
