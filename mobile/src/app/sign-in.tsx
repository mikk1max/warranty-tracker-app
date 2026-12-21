import React from 'react';
import { router } from 'expo-router';
import { SignInScreen } from '../screens/SignInScreen';

export default function SignInRoute() {
  return <SignInScreen onSignedIn={() => router.replace('/')} />;
}
