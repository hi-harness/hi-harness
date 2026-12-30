Pod::Spec.new do |s|
  s.name           = 'HhHubCrypto'
  s.version        = '1.0.0'
  s.summary        = 'CryptoKit provider for hi harness Hub pairing and encrypted transport'
  s.description    = 'Provides signing, key agreement, authenticated encryption and local QR code detection.'
  s.license        = 'MIT'
  s.author         = 'hi harness'
  s.homepage       = 'https://github.com/hi-harness/hi-harness'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = "**/*.{h,m,swift}"
end
