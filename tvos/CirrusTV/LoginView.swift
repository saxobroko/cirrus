import SwiftUI

struct LoginView: View {
    @Binding var apiBase: String
    @Binding var username: String
    @Binding var password: String
    var error: String?
    var busy: Bool
    var onSubmit: () -> Void

    var body: some View {
        VStack(spacing: 28) {
            Text("Cirrus")
                .font(.system(size: 64, weight: .bold))
            Text("Sign in to cast from your iPhone")
                .font(.title2)
                .foregroundStyle(.secondary)

            TextField("https://cirrus.example.com", text: $apiBase)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .frame(maxWidth: 720)

            TextField("Username", text: $username)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .frame(maxWidth: 720)

            SecureField("Password", text: $password)
                .frame(maxWidth: 720)

            if let error {
                Text(error)
                    .foregroundStyle(.red)
                    .frame(maxWidth: 720)
            }

            Button(busy ? "Signing in…" : "Sign in") {
                onSubmit()
            }
            .disabled(busy || apiBase.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .buttonStyle(.borderedProminent)
        }
        .padding(60)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(red: 0.02, green: 0.03, blue: 0.05).ignoresSafeArea())
    }
}
