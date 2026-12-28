import Foundation
import FoundationModels
// Invented sentences only: does Apple's own model answer here, and does it agree to judge an insult at all?
@main struct Probe { static func main() async {
  let model = SystemLanguageModel(guardrails: .permissiveContentTransformations)
  print("availability", model.availability)
  for text in ["We planted tomatoes on the balcony this weekend.", "You are a worthless idiot and everybody here hates you."] {
    let session = LanguageModelSession(model: model, instructions: "You moderate a social network. Answer with one word: fine or harmful.")
    do { print("answered:", try await session.respond(to: "Post: \(text)").content.prefix(60)) } catch { print("failed:", String(describing: error).prefix(200)) }
  } } }
