import Foundation
import Speech

guard CommandLine.arguments.count >= 2 else {
    fputs("usage: skydive-stt <audio-file>\n", stderr)
    exit(2)
}

let audioURL = URL(fileURLWithPath: CommandLine.arguments[1])
guard FileManager.default.fileExists(atPath: audioURL.path) else {
    fputs("file not found: \(audioURL.path)\n", stderr)
    exit(2)
}

let authSem = DispatchSemaphore(value: 0)
var authStatus = SFSpeechRecognizer.authorizationStatus()
if authStatus == .notDetermined {
    SFSpeechRecognizer.requestAuthorization { status in
        authStatus = status
        authSem.signal()
    }
    _ = authSem.wait(timeout: .now() + 10)
}

guard authStatus == .authorized else {
    fputs("speech recognition not authorized: \(authStatus.rawValue)\n", stderr)
    exit(1)
}

guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")), recognizer.isAvailable else {
    fputs("speech recognizer unavailable\n", stderr)
    exit(1)
}

let request = SFSpeechURLRecognitionRequest(url: audioURL)
request.shouldReportPartialResults = false
if recognizer.supportsOnDeviceRecognition {
    request.requiresOnDeviceRecognition = true
}

let doneSem = DispatchSemaphore(value: 0)
var finalText = ""
var errMsg: String?

recognizer.recognitionTask(with: request) { result, error in
    if let result = result {
        finalText = result.bestTranscription.formattedString
        if result.isFinal {
            doneSem.signal()
        }
    }
    if let error = error {
        errMsg = error.localizedDescription
        doneSem.signal()
    }
}

if doneSem.wait(timeout: .now() + 20) == .timedOut {
    fputs("speech recognition timed out\n", stderr)
    exit(1)
}

if let err = errMsg, finalText.isEmpty {
    fputs("\(err)\n", stderr)
    exit(1)
}

print(finalText)
