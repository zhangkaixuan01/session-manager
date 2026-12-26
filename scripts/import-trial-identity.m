// Read the freshly generated PEM pair through an anonymous pipe. The macOS
// security import CLI expects a seekable file. Never write the key to disk.
#import <Foundation/Foundation.h>
#import <Security/Security.h>

static void check(OSStatus status) {
    if (status == errSecSuccess) return;
    NSString *reason = CFBridgingRelease(SecCopyErrorMessageString(status, NULL));
    fprintf(stderr, "Keychain import failed (%d): %s\n", (int)status, reason.UTF8String);
    exit(1);
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 2 || isatty(STDIN_FILENO)) return 1;
        NSData *pair = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
        if (!pair.length) return 1;
        SecKeychainRef keychain = NULL;
        check(SecKeychainOpen(argv[1], &keychain));
        SecTrustedApplicationRef signer = NULL;
        check(SecTrustedApplicationCreateFromPath("/usr/bin/codesign", &signer));
        SecAccessRef access = NULL;
        NSArray *apps = @[CFBridgingRelease(signer)];
        check(SecAccessCreate(CFSTR("Session Manager Local Trial"), (__bridge CFArrayRef)apps, &access));
        NSArray *usage = @[(__bridge id)kSecAttrCanSign];
        // Deliberately omit kSecAttrIsExtractable from the explicit attribute list.
        NSArray *attrs = @[(__bridge id)kSecAttrIsPermanent, (__bridge id)kSecAttrIsSensitive];
        SecItemImportExportKeyParameters params = {
            .version = SEC_KEY_IMPORT_EXPORT_PARAMS_VERSION,
            .flags = kSecKeyImportOnlyOne,
            .accessRef = access,
            .keyUsage = (__bridge CFArrayRef)usage,
            .keyAttributes = (__bridge CFArrayRef)attrs
        };
        SecExternalFormat format = kSecFormatPEMSequence;
        SecExternalItemType type = kSecItemTypeAggregate;
        check(SecItemImport((__bridge CFDataRef)pair, NULL, &format, &type, 0, &params, keychain, NULL));
        CFRelease(access);
        CFRelease(keychain);
    }
    return 0;
}
