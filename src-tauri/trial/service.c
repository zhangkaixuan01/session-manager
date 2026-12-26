// Embedded, application-scoped XPC service. The caller cannot supply an account,
// a service name, a keychain, or an access policy.
#include "bridge.h"
#include <Security/Security.h>
#include <unistd.h>

static OSStatus handle(xpc_object_t request, xpc_object_t reply) {
    static const char service[] = HOST ".feishu";
    static const char account[] = "paired-bot-v1";
    const int64_t action = xpc_dictionary_get_int64(request, "op");
    if (action == HELLO) return errSecSuccess;
    if (action != LOAD && action != SAVE && action != FORGET) return errSecParam;
    size_t length = 0;
    const void *bytes = xpc_dictionary_get_data(request, "profile", &length);
    if (action == SAVE && (!bytes || !length || length > MAX_PROFILE)) return errSecParam;

    SecKeychainRef keychain = NULL;
    OSStatus status = SecKeychainCopyDomainDefault(kSecPreferencesDomainUser, &keychain);
    if (status != errSecSuccess) return status;
    SecKeychainItemRef item = NULL;
    UInt32 size = 0;
    void *data = NULL;
    status = SecKeychainFindGenericPassword(keychain, sizeof(service)-1, service,
        sizeof(account)-1, account, action == LOAD ? &size : NULL, action == LOAD ? &data : NULL, &item);
    if (status == errSecItemNotFound && action == SAVE) {
        status = SecKeychainAddGenericPassword(keychain, sizeof(service)-1, service,
            sizeof(account)-1, account, (UInt32)length, bytes, NULL);
    } else if (status == errSecSuccess) {
        if (action == LOAD) {
            if (size && size <= MAX_PROFILE) xpc_dictionary_set_data(reply, "profile", data, size);
            else status = errSecDecode;
        } else if (action == SAVE) {
            status = SecKeychainItemModifyContent(item, NULL, (UInt32)length, bytes);
        } else {
            status = SecKeychainItemDelete(item);
        }
    }
    if (data) SecKeychainItemFreeContent(NULL, data);
    if (item) CFRelease(item);
    CFRelease(keychain);
    return status;
}

static void connect_app(xpc_connection_t peer) {
    const char *host = "identifier \"" HOST "\" and certificate leaf = H\"" SM_CERT "\"";
    if (xpc_connection_set_peer_code_signing_requirement(peer, host)) {
        xpc_connection_cancel(peer);
        return;
    }
    xpc_connection_set_event_handler(peer, ^(xpc_object_t request) {
        if (xpc_get_type(request) != XPC_TYPE_DICTIONARY ||
            xpc_connection_get_euid(peer) != geteuid()) return;
        xpc_object_t reply = xpc_dictionary_create_reply(request);
        if (!reply) return;
        xpc_dictionary_set_int64(reply, "status", handle(request, reply));
        xpc_connection_send_message(peer, reply);
        xpc_release(reply);
    });
    xpc_connection_activate(peer);
}

int main(void) {
#ifdef SM_TEST_ID
    if (SecKeychainSetUserInteractionAllowed(false)) return 1;
#endif
    xpc_main(connect_app);
}
