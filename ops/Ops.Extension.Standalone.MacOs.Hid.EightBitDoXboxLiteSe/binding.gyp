{
  "targets": [
    {
      "target_name": "8bitdo_xbox",
      "sources": [
        "8bitdo_xbox.mm",
        "XboxControllerCore.m"
      ],
      "include_dirs": [
        "include"
      ],
      "link_settings": {
        "libraries": [
          "-framework IOKit",
          "-framework Foundation"
        ]
      },
      "xcode_settings": {
        "CLANG_ENABLE_OBJC_ARC": "YES",
        "OTHER_CFLAGS": [
          "-fobjc-arc"
        ],
        "OTHER_CPLUSPLUSFLAGS": [
          "-std=c++17",
          "-stdlib=libc++",
          "-fobjc-arc"
        ],
        "OTHER_LDFLAGS": [
          "-framework IOKit",
          "-framework Foundation"
        ],
        "MACOSX_DEPLOYMENT_TARGET": "12.0",
        "ARCHS": ["arm64"]
      }
    }
  ]
}
