import SwiftUI

struct LoginView: View {
    @Binding var apiBase: String
    @Binding var username: String
    @Binding var password: String
    var error: String?
    var busy: Bool
    var onSubmit: () -> Void

    @FocusState private var focused: Field?

    private enum Field: Hashable {
        case server, user, pass
    }

    var body: some View {
        VStack(spacing: 28) {
            Text("Cirrus")
                .font(.system(size: 64, weight: .bold))
            Text("Sign in to cast from your iPhone")
                .font(.title2)
                .foregroundStyle(.secondary)

            TextField("https://cirrus.example.com", text: $apiBase)
                .focused($focused, equals: .server)
                .frame(maxWidth: 720)
                .submitLabel(.next)
                .onSubmit { focused = .user }

            TextField("Username", text: $username)
                .focused($focused, equals: .user)
                .frame(maxWidth: 720)
                .submitLabel(.next)
                .onSubmit { focused = .pass }

            SecureField("Password", text: $password)
                .focused($focused, equals: .pass)
                .frame(maxWidth: 720)
                .submitLabel(.go)
                .onSubmit { onSubmit() }

            if let error {
                Text(error)
                    .foregroundStyle(.red)
                    .frame(maxWidth: 720)
            }

            Button(busy ? "Signing in…" : "Sign in") {
                onSubmit()
            }
            .disabled(busy || apiBase.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(60)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(red: 0.02, green: 0.03, blue: 0.05).ignoresSafeArea())
        .onAppear { focused = .server }
    }
}
