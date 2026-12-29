"use client";

import { useCallback, useEffect, useState } from 'react';
import { useForm, Controller } from 'react-hook-form';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { AlertTriangle, CheckCircle2, Loader2, Network, Save, XCircle } from 'lucide-react';
import {
  getDirectorySettings,
  saveDirectorySettings,
  testDirectoryConnection,
} from '@/actions/directory-settings';
import { useToast } from '@/hooks/use-toast';
import {
  fieldErrorEntries,
  testMessage,
  toConfig,
  toFormValues,
  type DirectoryFormValues,
  type TestMessage,
} from '@/lib/directory-form';

const MESSAGE_STYLES = {
  success: { icon: CheckCircle2, className: 'text-green-700' },
  warning: { icon: AlertTriangle, className: 'text-amber-700' },
  error: { icon: XCircle, className: 'text-red-700' },
};

function FieldError({ name, message }: { name: string; message?: string }) {
  if (!message) return null;
  return (
    <p className="text-sm text-destructive" data-testid={`directory-error-${name}`}>
      {message}
    </p>
  );
}

export function DirectorySettings() {
  const { toast } = useToast();
  const {
    register,
    control,
    watch,
    handleSubmit,
    reset,
    getValues,
    setValue,
    setError,
    clearErrors,
    formState: { errors, isSubmitting },
  } = useForm<DirectoryFormValues>();
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState<TestMessage | null>(null);

  const loadSettings = useCallback(async () => {
    setLoad('loading');
    try {
      const result = await getDirectorySettings();
      if (!result.ok) return setLoad('failed');
      reset(toFormValues(result.config));
      setLoad('ready');
    } catch {
      setLoad('failed');
    }
  }, [reset]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  // Do not keep the test password once the page is left.
  useEffect(() => {
    const forgetPassword = () => setValue('password', '');
    window.addEventListener('pagehide', forgetPassword);
    return () => {
      window.removeEventListener('pagehide', forgetPassword);
      forgetPassword();
    };
  }, [setValue]);

  const showFieldErrors = (fieldErrors: Partial<Record<string, string>> | undefined) => {
    for (const [field, text] of fieldErrorEntries(fieldErrors)) setError(field, { message: text });
  };

  const save = handleSubmit(async (values) => {
    clearErrors();
    try {
      const result = await saveDirectorySettings(toConfig(values));
      if (result.ok) {
        reset({ ...toFormValues(result.config), username: values.username, password: values.password });
        toast({ title: 'Directory settings saved', duration: 2000 });
        return;
      }
      showFieldErrors(result.fieldErrors);
      toast({ variant: 'destructive', title: 'Save failed', description: result.error });
    } catch {
      toast({ variant: 'destructive', title: 'Save failed', description: 'Could not save directory settings' });
    }
  });

  const test = async () => {
    clearErrors();
    setMessage(null);
    setTesting(true);
    try {
      const values = getValues();
      const result = await testDirectoryConnection(toConfig(values), values.username, values.password);
      if (!result.ok) showFieldErrors(result.fieldErrors);
      setMessage(testMessage(result));
    } catch {
      setMessage({ kind: 'error', text: 'Could not run the connection test' });
    } finally {
      setTesting(false);
    }
  };

  // Enter in a test field runs the test instead of saving the settings.
  const testOnEnter = (event: React.KeyboardEvent) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (!testing) test();
  };

  const textField = (
    name: 'url' | 'domain' | 'searchBase' | 'timeoutMs',
    label: string,
    placeholder: string
  ) => (
    <div className="space-y-2">
      <Label htmlFor={`directory-${name}`}>{label}</Label>
      <Input
        id={`directory-${name}`}
        data-testid={`directory-${name}`}
        placeholder={placeholder}
        inputMode={name === 'timeoutMs' ? 'numeric' : undefined}
        className="bg-card"
        aria-invalid={!!errors[name]}
        {...register(name)}
      />
      <FieldError name={name} message={errors[name]?.message} />
    </div>
  );

  const status = message ? MESSAGE_STYLES[message.kind] : null;

  return (
    <Card className="skeu-card" data-testid="directory-settings">
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Network className="h-5 w-5" /> Active Directory (LDAP)</CardTitle>
        <CardDescription>
          Connect to your company directory over LDAPS or StartTLS.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {load === 'loading' ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-6 w-6 animate-spin text-primary" />
          </div>
        ) : load === 'failed' ? (
          <div className="flex items-center justify-between gap-3" data-testid="directory-load-error">
            <p className="text-sm text-destructive">Could not load directory settings</p>
            <Button variant="outline" size="sm" onClick={loadSettings} data-testid="directory-retry">
              Retry
            </Button>
          </div>
        ) : (
          <form onSubmit={save} className="space-y-4" noValidate>
            <div className="flex items-center gap-3">
              <Controller
                control={control}
                name="enabled"
                render={({ field }) => (
                  <Switch
                    id="directory-enabled"
                    data-testid="directory-enabled"
                    checked={field.value}
                    onCheckedChange={field.onChange}
                  />
                )}
              />
              <Label htmlFor="directory-enabled">Enable directory sign-in</Label>
            </div>

            {textField('url', 'Server URL', 'ldaps://dc.example.com:636')}

            <div className="space-y-2">
              <Label>Security</Label>
              <Controller
                control={control}
                name="securityMode"
                render={({ field }) => (
                  <RadioGroup value={field.value} onValueChange={field.onChange} className="flex gap-6">
                    <div className="flex items-center gap-2">
                      <RadioGroupItem value="ldaps" id="directory-mode-ldaps" data-testid="directory-mode-ldaps" />
                      <Label htmlFor="directory-mode-ldaps">LDAPS</Label>
                    </div>
                    <div className="flex items-center gap-2">
                      <RadioGroupItem value="starttls" id="directory-mode-starttls" data-testid="directory-mode-starttls" />
                      <Label htmlFor="directory-mode-starttls">StartTLS</Label>
                    </div>
                  </RadioGroup>
                )}
              />
              <FieldError name="securityMode" message={errors.securityMode?.message} />
            </div>

            <div className="space-y-2">
              <Label htmlFor="directory-signInFormat">Sign-in format</Label>
              <Controller
                control={control}
                name="signInFormat"
                render={({ field }) => (
                  <Select value={field.value} onValueChange={field.onChange}>
                    <SelectTrigger id="directory-signInFormat" data-testid="directory-signInFormat" className="bg-card">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="upn">user@domain</SelectItem>
                      <SelectItem value="down-level">DOMAIN\user</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              />
              <FieldError name="signInFormat" message={errors.signInFormat?.message} />
            </div>

            {textField('domain', 'Domain', 'example.com')}
            {textField('searchBase', 'Search base', 'DC=example,DC=com')}
            {textField('timeoutMs', 'Timeout (ms)', '5000')}

            <div className="space-y-2">
              <Label htmlFor="directory-caCertificate">CA certificate</Label>
              <Textarea
                id="directory-caCertificate"
                data-testid="directory-caCertificate"
                placeholder="Optional PEM text"
                className="bg-card font-mono text-xs"
                rows={4}
                aria-invalid={!!errors.caCertificate}
                {...register('caCertificate')}
              />
              <FieldError name="caCertificate" message={errors.caCertificate?.message} />
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <Controller
                  control={control}
                  name="trustAllCertificates"
                  render={({ field }) => (
                    <Switch
                      id="directory-trustAllCertificates"
                      data-testid="directory-trustAllCertificates"
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  )}
                />
                <Label htmlFor="directory-trustAllCertificates">Trust all certificates</Label>
              </div>
              {watch('trustAllCertificates') && (
                <p className="flex items-center gap-2 text-sm text-amber-700" data-testid="directory-trust-all-warning">
                  <AlertTriangle className="h-4 w-4 shrink-0" /> The server is not verified, so sign-in passwords can be
                  intercepted. Use for testing only.
                </p>
              )}
            </div>

            <div className="space-y-3 rounded-xl border p-4">
              <p className="text-sm font-medium">Test with</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="directory-username">Username</Label>
                  <Input
                    id="directory-username"
                    data-testid="directory-username"
                    autoComplete="off"
                    className="bg-card"
                    aria-invalid={!!errors.username}
                    onKeyDown={testOnEnter}
                    {...register('username')}
                  />
                  <FieldError name="username" message={errors.username?.message} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="directory-password">Password</Label>
                  <Input
                    id="directory-password"
                    data-testid="directory-password"
                    type="password"
                    // Stops the browser filling in the admin's own password.
                    autoComplete="new-password"
                    className="bg-card"
                    aria-invalid={!!errors.password}
                    onKeyDown={testOnEnter}
                    {...register('password')}
                  />
                  <FieldError name="password" message={errors.password?.message} />
                </div>
              </div>
              <Button type="button" variant="outline" onClick={test} disabled={testing} data-testid="directory-test">
                {testing && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {testing ? 'Testing...' : 'Test connection'}
              </Button>
              <div aria-live="polite">
                {message && status && (
                  <p
                    className={`flex items-center gap-2 text-sm ${status.className}`}
                    data-testid="directory-test-result"
                    data-kind={message.kind}
                  >
                    <status.icon className="h-4 w-4 shrink-0" /> {message.text}
                  </p>
                )}
              </div>
            </div>

            <div className="flex justify-end">
              <Button type="submit" disabled={isSubmitting} className="skeu-btn border-0" data-testid="directory-save">
                {isSubmitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                {isSubmitting ? 'Saving...' : 'Save settings'}
              </Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
