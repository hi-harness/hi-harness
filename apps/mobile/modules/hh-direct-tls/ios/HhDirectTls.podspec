Pod::Spec.new do |s|
  s.name           = 'HhDirectTls'
  s.version        = '1.0.0'
  s.summary        = 'Pinned SPKI and CA-verified HTTPS/WSS transport for hi harness mobile'
  s.description    = 'Provides isolated URLSession TLS pinning, strict redirect blocking, cancellation, binary upload/download, and WebSocket transport.'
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
